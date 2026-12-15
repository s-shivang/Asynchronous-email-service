const { Pool } = require("pg");
const { buildPoolConfig, describeDatabase } = require("../config/database");
const { withTimeout } = require("../utils/withTimeout");

/**
 * PostgreSQL access for one process. All SQL is parameterized ($1, $2 ...).
 * withTransaction() is the primitive Phase 2's transactional outbox builds on.
 *
 * @param {{ env: object, logger: object, PoolImpl?: typeof Pool }} deps
 */
const createDatabase = ({ env, logger, PoolImpl = Pool }) => {
    const pool = new PoolImpl(buildPoolConfig(env));
    let closed = false;

    pool.on("error", (error) => {
        // Idle client errors (server restart, network blip). The pool drops
        // the client; the next query gets a fresh one.
        logger.warn("database.idle-client-error", { error });
    });

    const query = (text, params = []) => pool.query(text, params);

    const withClient = async (fn) => {
        const client = await pool.connect();
        try {
            return await fn(client);
        } finally {
            client.release();
        }
    };

    const withTransaction = (fn) =>
        withClient(async (client) => {
            await client.query("BEGIN");
            try {
                const result = await fn(client);
                await client.query("COMMIT");
                return result;
            } catch (error) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    logger.error("database.rollback-failed", { error: rollbackError });
                }
                throw error;
            }
        });

    const ping = async (timeoutMs = env.DATABASE_CONNECT_TIMEOUT_MS) => {
        const result = await withTimeout(pool.query("SELECT 1 AS ok"), timeoutMs, "database ping");
        if (!result || !result.rows || result.rows[0]?.ok !== 1) {
            throw new Error("database ping returned an unexpected result");
        }
        return true;
    };

    const close = async () => {
        if (closed) return;
        closed = true;
        await pool.end();
        logger.info("database.closed");
    };

    logger.info("database.configured", { url: describeDatabase(env), poolMax: env.DATABASE_POOL_MAX });

    return { pool, query, withClient, withTransaction, ping, close, isClosed: () => closed };
};

module.exports = { createDatabase };
