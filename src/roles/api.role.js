const http = require("http");
const { createApp } = require("../app");
const { createDatabase } = require("../db");
const { createRedisConnection } = require("../queue/connection");
const { createQueueRegistry } = require("../queue/queueFactory");
const { createReadinessService } = require("../services/readiness.service");
const { createMigrationReadinessCheck } = require("../db/migrationReadiness");
const { withTimeout } = require("../utils/withTimeout");

/**
 * email-api: HTTP surface (/health, /ready, /internal/*).
 *  - PostgreSQL must be reachable at boot (a wrong DATABASE_URL is a
 *    deployment error that has to surface immediately).
 *  - Redis/BullMQ are initialised but a failure is NOT fatal: by design the
 *    API keeps committing work to PostgreSQL while Redis is down (outbox),
 *    and /ready reports the degraded state so traffic can be held upstream.
 */
const start = async ({ env, logger, shutdown }) => {
    const db = createDatabase({ env, logger });
    await withTimeout(db.ping(env.STARTUP_DEPENDENCY_TIMEOUT_MS), env.STARTUP_DEPENDENCY_TIMEOUT_MS, "database startup check");
    logger.info("database.ready");

    const redis = createRedisConnection({ env, logger, name: "api" });
    const queues = createQueueRegistry({ env, logger, connection: redis });
    try {
        await redis.connect();
        await queues.init();
    } catch (error) {
        logger.warn("redis.unavailable-at-startup", { error: { message: error.message }, note: "readiness will report redis/queues as down; PostgreSQL remains authoritative" });
    }

    const migrationReadiness = createMigrationReadinessCheck({ db, ttlMs: env.MIGRATION_READINESS_CACHE_MS });
    const readiness = createReadinessService({
        timeoutMs: env.READINESS_CHECK_TIMEOUT_MS,
        logger,
        checks: {
            database: () => db.ping(env.READINESS_CHECK_TIMEOUT_MS),
            // Phase 13 fix: previously REQUIRED, contradicting this file's
            // own comment above ("a [Redis] failure is NOT fatal... /ready
            // reports the degraded state so traffic can be held upstream")
            // -- a required check does the opposite of "hold upstream",
            // it actively REMOVES this role from rotation via a 503 for
            // exactly the outage its architecture is built to survive
            // (acceptance commits to PostgreSQL only; see
            // emailAcceptance.service.js). `required: false` keeps `redis`/
            // `queues` visible in the checks payload (still surfaced,
            // still logged) without them flipping the overall `ready` verdict.
            redis: { check: () => redis.ping(env.READINESS_CHECK_TIMEOUT_MS), required: false },
            queues: { check: () => queues.ping(env.READINESS_CHECK_TIMEOUT_MS), required: false },
            migrations: () => migrationReadiness.check(),
        },
    });

    // Phase 13: the SAME connection BullMQ Queues already share (see the
    // comment on createRedisConnection) also backs the tenant admission
    // rate limiter -- best-effort only (see tenantRateLimit.service.js), so
    // handing it over here never turns a Redis outage into an acceptance outage.
    const app = createApp({ env, logger, readiness, db, redisClient: redis.client });
    const server = http.createServer(app);
    server.requestTimeout = env.HTTP_REQUEST_TIMEOUT_MS;
    server.headersTimeout = Math.min(env.HTTP_REQUEST_TIMEOUT_MS, 60000);
    server.keepAliveTimeout = 65000;

    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(env.PORT, "0.0.0.0", () => {
            server.off("error", reject);
            resolve();
        });
    });
    logger.info("http.listening", { port: env.PORT });

    // Close order = registration order (docs/phase-1-foundation.md).
    shutdown.register("http-server", () =>
        new Promise((resolve) => {
            server.close(() => resolve());
            if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
            setTimeout(() => {
                if (typeof server.closeAllConnections === "function") server.closeAllConnections();
            }, 2000).unref();
        })
    );
    shutdown.register("queues", () => queues.closeAll());
    shutdown.register("redis", () => redis.close());
    shutdown.register("database", () => db.close());

    return { server, db, redis, queues, readiness };
};

module.exports = { start };
