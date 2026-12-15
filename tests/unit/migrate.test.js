const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { listMigrationFiles, plan, up, down, status, checksum, MIGRATIONS_DIR } = require("../../src/db/migrate");

// A fake pg client that records SQL and emulates schema_migrations in memory.
const fakeClient = ({ failOn } = {}) => {
    const rows = [];
    const log = [];
    return {
        rows,
        log,
        async query(text, params = []) {
            log.push(text.trim().split("\n")[0].trim());
            if (text.includes("INSERT INTO schema_migrations")) {
                rows.push({ name: params[0], checksum: params[1], applied_at: new Date() });
                return { rows: [] };
            }
            if (text.includes("DELETE FROM schema_migrations")) {
                const idx = rows.findIndex((r) => r.name === params[0]);
                if (idx >= 0) rows.splice(idx, 1);
                return { rows: [] };
            }
            if (text.includes("FROM schema_migrations")) return { rows: [...rows] };
            if (failOn && text.includes(failOn)) throw new Error(`boom on ${failOn}`);
            return { rows: [] };
        },
    };
};

const tmpMigrations = (files) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aes-mig-"));
    for (const [name, sql] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), sql);
    return dir;
};

test("real migrations directory is well-formed and 001 has a down file", () => {
    const files = listMigrationFiles(MIGRATIONS_DIR);
    assert.ok(files.length >= 1);
    assert.equal(files[0].name, "001_service_foundation.sql");
    assert.ok(files[0].downPath);
});

test("files are ordered by version, duplicates rejected, non-matching names ignored", () => {
    const dir = tmpMigrations({ "010_b.sql": "", "002_a.sql": "", "002_a.down.sql": "", "notes.txt": "", "README.md": "" });
    const files = listMigrationFiles(dir);
    assert.deepEqual(files.map((f) => f.name), ["002_a.sql", "010_b.sql"]);
    assert.ok(files[0].downPath);
    assert.equal(files[1].downPath, null);

    const dup = tmpMigrations({ "001_a.sql": "", "001_b.sql": "" });
    assert.throws(() => listMigrationFiles(dup), /Duplicate migration version 001/);
});

test("plan detects pending, applied, drift, missing and out-of-order", () => {
    const files = [
        { name: "001_a.sql", version: 1 },
        { name: "002_b.sql", version: 2 },
        { name: "003_c.sql", version: 3 },
    ];
    const read = (f) => `-- ${f.name}`;
    const applied = [
        { name: "001_a.sql", checksum: checksum("-- 001_a.sql") },
        { name: "003_c.sql", checksum: "0".repeat(64) },
        { name: "000_gone.sql", checksum: "1".repeat(64) },
    ];
    const planned = plan(files, applied, read);
    assert.deepEqual(planned.done.map((d) => d.name), ["001_a.sql"]);
    assert.deepEqual(planned.pending.map((p) => p.name), ["002_b.sql"]);
    assert.deepEqual(planned.drift.map((d) => d.name), ["003_c.sql"]);
    assert.deepEqual(planned.missingFiles, ["000_gone.sql"]);
    assert.deepEqual(planned.outOfOrder, ["002_b.sql"]);
});

test("up applies pending migrations once, transactionally, and records checksums", async () => {
    const dir = tmpMigrations({
        "001_a.sql": "CREATE TABLE a (id int);",
        "002_b.sql": "-- migrate: no-transaction\nCREATE INDEX CONCURRENTLY ix ON a (id);",
    });
    const files = listMigrationFiles(dir);
    const client = fakeClient();
    const logs = [];
    const first = await up(client, { files, log: (m) => logs.push(m) });
    assert.deepEqual(first.applied, ["001_a.sql", "002_b.sql"]);
    assert.equal(client.rows.length, 2);
    assert.equal(client.rows[0].checksum, checksum("CREATE TABLE a (id int);"));

    // Transaction wrapping: BEGIN/COMMIT around 001 only, none around the no-transaction file.
    const seq = client.log.join(" | ");
    assert.ok(seq.includes("BEGIN | CREATE TABLE a (id int); | INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2) | COMMIT"));
    assert.ok(seq.includes("SELECT pg_advisory_lock($1)") && seq.includes("SELECT pg_advisory_unlock($1)"));
    const afterCommit = seq.split("COMMIT")[1];
    assert.ok(!afterCommit.includes("BEGIN"));

    const second = await up(client, { files, log: () => {} });
    assert.deepEqual(second.applied, []);
    assert.equal(client.rows.length, 2);
});

test("a failing migration rolls back, is not recorded, and stops the run", async () => {
    const dir = tmpMigrations({ "001_a.sql": "CREATE TABLE a (id int);", "002_b.sql": "CREATE TABLE b_fail (id int);", "003_c.sql": "CREATE TABLE c (id int);" });
    const files = listMigrationFiles(dir);
    const client = fakeClient({ failOn: "b_fail" });
    await assert.rejects(up(client, { files, log: () => {} }), /Migration 002_b.sql failed: boom on b_fail/);
    assert.deepEqual(client.rows.map((r) => r.name), ["001_a.sql"]);
    assert.ok(client.log.includes("ROLLBACK"));
    assert.ok(!client.log.some((l) => l.includes("CREATE TABLE c")));
});

test("drift in an applied file is refused with a clear error", async () => {
    const dir = tmpMigrations({ "001_a.sql": "CREATE TABLE a (id int);" });
    const files = listMigrationFiles(dir);
    const client = fakeClient();
    await up(client, { files, log: () => {} });
    fs.writeFileSync(path.join(dir, "001_a.sql"), "CREATE TABLE a (id bigint);");
    await assert.rejects(up(client, { files: listMigrationFiles(dir), log: () => {} }), /modified after being applied/);
    const report = await status(client, { files: listMigrationFiles(dir) });
    assert.equal(report.drift.length, 1);
});

test("down reverts the last migration using its .down.sql and refuses without one", async () => {
    const dir = tmpMigrations({
        "001_a.sql": "CREATE TABLE a (id int);",
        "001_a.down.sql": "DROP TABLE a;",
        "002_b.sql": "CREATE TABLE b (id int);",
    });
    const files = listMigrationFiles(dir);
    const client = fakeClient();
    await up(client, { files, log: () => {} });
    await assert.rejects(down(client, { files, log: () => {} }), /no 002_b.down.sql/);
    client.rows.pop(); // pretend 002 was reverted manually
    const result = await down(client, { files, log: () => {} });
    assert.equal(result.reverted, "001_a.sql");
    assert.equal(client.rows.length, 0);
    assert.ok(client.log.includes("DROP TABLE a;"));
    const report = await status(client, { files });
    assert.deepEqual(report.pending, ["001_a.sql", "002_b.sql"]);
});
