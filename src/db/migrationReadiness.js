// Lightweight, cached "is the schema up to date" readiness check (Phase 3
// §37). Re-verifies against schema_migrations at most once per `ttlMs`
// rather than introspecting the schema on every /ready call; a cached
// positive is trusted for the TTL window, and a failure clears the cache so
// the very next check re-verifies rather than staying falsely green.
const migrate = require("./migrate");

/**
 * @param {{ db: { withClient: Function }, ttlMs: number }} deps
 * @returns {{ check: () => Promise<boolean> }}
 */
const createMigrationReadinessCheck = ({ db, ttlMs }) => {
    let cachedAt = 0;
    let cachedResult = null;

    const check = async () => {
        const now = Date.now();
        if (cachedResult !== null && now - cachedAt < ttlMs) {
            if (!cachedResult) throw new Error("database schema has pending or drifted migrations (cached)");
            return true;
        }

        const upToDate = await db.withClient((client) => migrate.isUpToDate(client));
        cachedResult = upToDate;
        cachedAt = now;
        if (!upToDate) throw new Error("database schema has pending or drifted migrations");
        return true;
    };

    return { check };
};

module.exports = { createMigrationReadinessCheck };
