// Migration runner adapted from WhatsApp-Bulk-Messaging-Service/src/db/migrate.js
// with three additions: a checksum per applied file (drift detection), an
// advisory lock (two deployers cannot race), and `status` / `down` commands.
//
//   node src/db/migrate.js up       apply pending migrations in order
//   node src/db/migrate.js status   report applied / pending / drift
//   node src/db/migrate.js down     revert the most recent migration (needs NNN_name.down.sql)
//
// Files: src/db/migrations/NNN_name.sql (+ optional NNN_name.down.sql).
// Each migration runs inside BEGIN/COMMIT unless its first line is
// `-- migrate: no-transaction` (for CREATE INDEX CONCURRENTLY and friends).
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MIGRATIONS_DIR = path.join(__dirname, "migrations");
const FILE_RE = /^(\d{3,})_([a-z0-9_]+)\.sql$/;
const ADVISORY_LOCK_KEY = 726400101; // arbitrary, unique to this service
const NO_TRANSACTION_MARKER = "-- migrate: no-transaction";

const checksum = (sql) => crypto.createHash("sha256").update(sql, "utf8").digest("hex");

/**
 * @param {string} dir
 * @returns {Array<{ name: string, version: number, upPath: string, downPath: string|null }>}
 */
const listMigrationFiles = (dir = MIGRATIONS_DIR) => {
    if (!fs.existsSync(dir)) return [];
    const files = fs
        .readdirSync(dir)
        .filter((file) => FILE_RE.test(file))
        .sort();

    const seen = new Map();
    return files.map((file) => {
        const [, versionText, slug] = FILE_RE.exec(file);
        const version = Number(versionText);
        if (seen.has(version)) {
            throw new Error(`Duplicate migration version ${versionText}: "${seen.get(version)}" and "${file}"`);
        }
        seen.set(version, file);
        const downName = `${versionText}_${slug}.down.sql`;
        const downPath = path.join(dir, downName);
        return { name: file, version, upPath: path.join(dir, file), downPath: fs.existsSync(downPath) ? downPath : null };
    });
};

const readSql = (filePath) => fs.readFileSync(filePath, "utf8");

const ensureMigrationsTable = async (client) => {
    await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
            name       VARCHAR(255) PRIMARY KEY,
            checksum   CHAR(64) NOT NULL,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
    `);
};

const readApplied = async (client) => {
    const result = await client.query("SELECT name, checksum, applied_at FROM schema_migrations ORDER BY name");
    return result.rows;
};

/**
 * Pure planning: which files are pending, which applied rows drifted or lost their file.
 * @param {Array} files from listMigrationFiles
 * @param {Array<{name:string, checksum:string}>} applied rows from schema_migrations
 * @param {(file:object)=>string} [read] injectable for tests
 */
const plan = (files, applied, read = (file) => readSql(file.upPath)) => {
    const appliedByName = new Map(applied.map((row) => [row.name, row]));
    const fileNames = new Set(files.map((f) => f.name));

    const pending = [];
    const drift = [];
    const done = [];
    for (const file of files) {
        const sql = read(file);
        const sum = checksum(sql);
        const row = appliedByName.get(file.name);
        if (!row) {
            pending.push({ ...file, sql, checksum: sum });
        } else if (row.checksum !== sum) {
            drift.push({ name: file.name, expected: row.checksum, actual: sum });
        } else {
            done.push({ name: file.name, appliedAt: row.applied_at });
        }
    }
    const missingFiles = applied.filter((row) => !fileNames.has(row.name)).map((row) => row.name);

    // Applied migrations must be a prefix of the ordered file list.
    const lastAppliedIndex = files.reduce((acc, file, index) => (appliedByName.has(file.name) ? index : acc), -1);
    const outOfOrder = pending.filter((file) => files.findIndex((f) => f.name === file.name) < lastAppliedIndex).map((f) => f.name);

    return { pending, drift, done, missingFiles, outOfOrder };
};

const withLock = async (client, fn) => {
    await client.query("SELECT pg_advisory_lock($1)", [ADVISORY_LOCK_KEY]);
    try {
        return await fn();
    } finally {
        await client.query("SELECT pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY]);
    }
};

const assertConsistent = (planned) => {
    if (planned.drift.length) {
        const list = planned.drift.map((d) => `  - ${d.name} (applied ${d.expected.slice(0, 12)}…, file ${d.actual.slice(0, 12)}…)`).join("\n");
        throw new Error(`Applied migration files were modified after being applied:\n${list}\nRestore the original files or write a new migration.`);
    }
    if (planned.missingFiles.length) {
        throw new Error(`Applied migrations have no file on disk: ${planned.missingFiles.join(", ")}`);
    }
    if (planned.outOfOrder.length) {
        throw new Error(`Pending migrations are older than already-applied ones: ${planned.outOfOrder.join(", ")}`);
    }
};

/**
 * Apply all pending migrations. Each file is applied in its own transaction
 * (unless marked no-transaction) and recorded atomically with it, so a
 * failure leaves the database at the last successful migration.
 * @param {{ query: Function }} client single pg client
 * @param {{ files?: Array, log?: Function }} [options]
 * @returns {Promise<{ applied: string[] }>}
 */
const up = async (client, { files = listMigrationFiles(), log = console.log } = {}) =>
    withLock(client, async () => {
        await ensureMigrationsTable(client);
        const planned = plan(files, await readApplied(client));
        assertConsistent(planned);

        const applied = [];
        for (const migration of planned.pending) {
            const transactional = !migration.sql.trimStart().startsWith(NO_TRANSACTION_MARKER);
            log(`Applying migration: ${migration.name}${transactional ? "" : " (no transaction)"}`);
            if (transactional) await client.query("BEGIN");
            try {
                await client.query(migration.sql);
                await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [migration.name, migration.checksum]);
                if (transactional) await client.query("COMMIT");
            } catch (error) {
                if (transactional) {
                    await client.query("ROLLBACK").catch(() => {});
                }
                throw new Error(`Migration ${migration.name} failed: ${error.message}`);
            }
            applied.push(migration.name);
        }
        log(applied.length ? `Migrations complete (${applied.length} applied).` : "No pending migrations.");
        return { applied };
    });

/**
 * Revert the most recently applied migration using its .down.sql.
 */
const down = async (client, { files = listMigrationFiles(), log = console.log } = {}) =>
    withLock(client, async () => {
        await ensureMigrationsTable(client);
        const appliedRows = await readApplied(client);
        if (!appliedRows.length) {
            log("Nothing to revert.");
            return { reverted: null };
        }
        const last = appliedRows[appliedRows.length - 1];
        const file = files.find((f) => f.name === last.name);
        if (!file) throw new Error(`Cannot revert ${last.name}: migration file not found`);
        if (!file.downPath) throw new Error(`Cannot revert ${last.name}: no ${last.name.replace(/\.sql$/, ".down.sql")} file`);

        const sql = readSql(file.downPath);
        const transactional = !sql.trimStart().startsWith(NO_TRANSACTION_MARKER);
        log(`Reverting migration: ${last.name}`);
        if (transactional) await client.query("BEGIN");
        try {
            await client.query(sql);
            await client.query("DELETE FROM schema_migrations WHERE name = $1", [last.name]);
            if (transactional) await client.query("COMMIT");
        } catch (error) {
            if (transactional) await client.query("ROLLBACK").catch(() => {});
            throw new Error(`Revert of ${last.name} failed: ${error.message}`);
        }
        log("Revert complete.");
        return { reverted: last.name };
    });

/**
 * @returns {Promise<{ applied: Array, pending: string[], drift: Array, missingFiles: string[] }>}
 */
const status = async (client, { files = listMigrationFiles() } = {}) => {
    await ensureMigrationsTable(client);
    const planned = plan(files, await readApplied(client));
    return {
        applied: planned.done,
        pending: planned.pending.map((p) => p.name),
        drift: planned.drift,
        missingFiles: planned.missingFiles,
        outOfOrder: planned.outOfOrder,
    };
};

/** Used by readiness in later phases: true when no migration is pending or drifted. */
const isUpToDate = async (client, options) => {
    const report = await status(client, options);
    return report.pending.length === 0 && report.drift.length === 0 && report.missingFiles.length === 0;
};

const runCli = async (command) => {
    const { Client } = require("pg");
    const { loadDatabaseEnv } = require("../config/env");
    const { describeUrl } = require("../logging/redaction");

    const env = loadDatabaseEnv();
    const client = new Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: env.DATABASE_CONNECT_TIMEOUT_MS });
    console.log(`Database: ${describeUrl(env.DATABASE_URL)}`);
    await client.connect();
    try {
        if (command === "up") return await up(client);
        if (command === "down") return await down(client);
        if (command === "status") {
            const report = await status(client);
            console.log(JSON.stringify(report, null, 2));
            if (report.drift.length || report.missingFiles.length || report.outOfOrder.length) {
                process.exitCode = 2;
            }
            return report;
        }
        throw new Error(`Unknown command "${command}". Use: up | status | down`);
    } finally {
        await client.end();
    }
};

if (require.main === module) {
    runCli(process.argv[2] || "up").catch((error) => {
        console.error(`Migration command failed: ${error.message}`);
        process.exit(1);
    });
}

module.exports = { listMigrationFiles, plan, up, down, status, isUpToDate, checksum, MIGRATIONS_DIR, FILE_RE };
