const crypto = require("crypto");
const os = require("os");
const { createDatabase } = require("../db");
const { createMigrationReadinessCheck } = require("../db/migrationReadiness");
const { createRedisConnection } = require("../queue/connection");
const { createQueueRegistry } = require("../queue/queueFactory");
const { createReadinessService } = require("../services/readiness.service");
const { createOutboxPublisherService } = require("../services/outboxPublisher.service");
const { createPollingLoop } = require("../utils/pollingLoop");
const { withTimeout } = require("../utils/withTimeout");

/**
 * email-outbox: claims PENDING outbox rows and publishes BullMQ jobs. See
 * docs/phase-3-queue-reliability.md "Outbox publisher algorithm" for the
 * full delivery-guarantee writeup. PostgreSQL must be reachable at boot
 * (same reasoning as email-api); Redis/BullMQ are initialised but a startup
 * failure is not fatal -- the publisher keeps polling and PENDING rows stay
 * durable in PostgreSQL until Redis returns.
 *
 * No HTTP surface (matches Phase 1): readiness is exposed as an in-process
 * `readiness.check()` (same shape as email-api's), used by tests and
 * observable through structured logs (outbox.claimed/published/publish_failed).
 */
const start = async ({ env, logger, shutdown }) => {
    const publisherId = `outbox:${os.hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;

    const db = createDatabase({ env, logger });
    await withTimeout(db.ping(env.STARTUP_DEPENDENCY_TIMEOUT_MS), env.STARTUP_DEPENDENCY_TIMEOUT_MS, "database startup check");
    logger.info("database.ready");

    const redis = createRedisConnection({ env, logger, name: "outbox" });
    const queues = createQueueRegistry({ env, logger, connection: redis });
    try {
        await redis.connect();
        await queues.init();
    } catch (error) {
        logger.warn("redis.unavailable-at-startup", { error: { message: error.message }, note: "publisher will keep polling; committed rows stay PENDING until Redis returns" });
    }

    const migrationReadiness = createMigrationReadinessCheck({ db, ttlMs: env.MIGRATION_READINESS_CACHE_MS });
    const readiness = createReadinessService({
        timeoutMs: env.READINESS_CHECK_TIMEOUT_MS,
        logger,
        checks: {
            database: () => db.ping(env.READINESS_CHECK_TIMEOUT_MS),
            redis: () => redis.ping(env.READINESS_CHECK_TIMEOUT_MS),
            queues: () => queues.ping(env.READINESS_CHECK_TIMEOUT_MS),
            migrations: () => migrationReadiness.check(),
        },
    });

    const publisher = createOutboxPublisherService({ env, logger, db, queues, publisherId });

    const loop = createPollingLoop({
        name: "outbox-publisher",
        intervalMs: env.EMAIL_OUTBOX_POLL_INTERVAL_MS,
        logger,
        onTick: () => publisher.tick(),
    });
    loop.start();
    logger.info("outbox.started", { publisherId, pollIntervalMs: env.EMAIL_OUTBOX_POLL_INTERVAL_MS, batchSize: env.EMAIL_OUTBOX_BATCH_SIZE });

    shutdown.register("outbox-loop", () => loop.stop());
    shutdown.register("queues", () => queues.closeAll());
    shutdown.register("redis", () => redis.close());
    shutdown.register("database", () => db.close());

    return { db, redis, queues, loop, readiness, publisherId, publisher };
};

module.exports = { start };
