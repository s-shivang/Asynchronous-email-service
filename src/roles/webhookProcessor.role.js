const { createDatabase } = require("../db");
const { createMigrationReadinessCheck } = require("../db/migrationReadiness");
const { createReadinessService } = require("../services/readiness.service");
const { createWebhookProcessorService } = require("../services/webhookProcessor.service");
const { createPollingLoop } = require("../utils/pollingLoop");
const { withTimeout } = require("../utils/withTimeout");

/**
 * email-webhook-processor: turns durably-persisted RECEIVED webhook events
 * into recipient/message delivery-feedback state changes and suppressions
 * (Phase 10). Pure PostgreSQL polling loop, same shape as
 * reconciliation.role.js -- no Redis/BullMQ dependency of its own, so a
 * Redis outage cannot lose or delay a webhook event (spec §30-31): the
 * public ingestion endpoint (webhookIngestion role, mounted on email-api)
 * already committed the row to PostgreSQL before this role ever sees it.
 */
const start = async ({ env, logger, shutdown }) => {
    const db = createDatabase({ env, logger });
    await withTimeout(db.ping(env.STARTUP_DEPENDENCY_TIMEOUT_MS), env.STARTUP_DEPENDENCY_TIMEOUT_MS, "database startup check");
    logger.info("database.ready");

    const migrationReadiness = createMigrationReadinessCheck({ db, ttlMs: env.MIGRATION_READINESS_CACHE_MS });
    const readiness = createReadinessService({
        timeoutMs: env.READINESS_CHECK_TIMEOUT_MS,
        logger,
        checks: {
            database: () => db.ping(env.READINESS_CHECK_TIMEOUT_MS),
            migrations: () => migrationReadiness.check(),
        },
    });

    const webhookProcessor = createWebhookProcessorService({ env, logger, db });

    const loop = createPollingLoop({
        name: "webhook-processor",
        intervalMs: env.EMAIL_WEBHOOK_PROCESSOR_POLL_INTERVAL_MS,
        logger,
        onTick: () => webhookProcessor.tick(),
    });
    loop.start();
    logger.info("webhook_processor.started", { pollIntervalMs: env.EMAIL_WEBHOOK_PROCESSOR_POLL_INTERVAL_MS, batchSize: env.EMAIL_WEBHOOK_PROCESSOR_BATCH_SIZE });

    shutdown.register("webhook-processor-loop", () => loop.stop());
    shutdown.register("database", () => db.close());

    return { db, loop, readiness, webhookProcessor };
};

module.exports = { start };
