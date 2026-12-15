const { createDatabase } = require("../db");
const { createMigrationReadinessCheck } = require("../db/migrationReadiness");
const { createReadinessService } = require("../services/readiness.service");
const { createDeliveryAttemptService } = require("../services/deliveryAttempt.service");
const { createReconciliationService } = require("../services/reconciliation.service");
const { createPollingLoop } = require("../utils/pollingLoop");
const { withTimeout } = require("../utils/withTimeout");

/**
 * email-reconciliation: closes the Phase 3 gap where a worker crash leaves
 * an email stuck in PROCESSING forever, and recovers the Phase 3
 * provider-disabled backlog now that a real executor exists. No HTTP
 * surface, no Redis/BullMQ dependency of its own for the stale-PROCESSING
 * pass (it only reads/writes PostgreSQL through the same
 * deliveryAttempt.service.js mechanics the worker uses); the backlog pass
 * writes new email_outbox PENDING rows, which the existing email-outbox
 * role's publisher picks up exactly like any other row -- this role never
 * talks to Redis directly. See docs/phase-4-smtp-provider.md "Stale
 * PROCESSING reconciliation" and "Phase 3 backlog recovery".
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

    const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db });
    const reconciliation = createReconciliationService({ env, logger, db, deliveryAttemptService });

    const loop = createPollingLoop({
        name: "reconciliation",
        intervalMs: env.EMAIL_RECONCILIATION_POLL_INTERVAL_MS,
        logger,
        onTick: () => reconciliation.tick(),
    });
    loop.start();
    logger.info("reconciliation.started", { pollIntervalMs: env.EMAIL_RECONCILIATION_POLL_INTERVAL_MS, staleMs: env.EMAIL_PROCESSING_STALE_MS });

    // Phase 13 hardening: idempotency-key expiry cleanup shares this same
    // role/process rather than a dedicated PM2 process, on its own much
    // slower (default 6h) cadence -- see reconciliation.service.js's
    // cleanupIdempotency() doc comment for why this is pure storage hygiene,
    // never a correctness dependency.
    const idempotencyCleanupLoop = createPollingLoop({
        name: "idempotency-cleanup",
        intervalMs: env.EMAIL_IDEMPOTENCY_CLEANUP_INTERVAL_MS,
        logger,
        onTick: () => reconciliation.cleanupIdempotency(),
    });
    idempotencyCleanupLoop.start();
    logger.info("idempotency_cleanup.started", { pollIntervalMs: env.EMAIL_IDEMPOTENCY_CLEANUP_INTERVAL_MS, batchSize: env.EMAIL_IDEMPOTENCY_CLEANUP_BATCH_SIZE });

    shutdown.register("reconciliation-loop", () => loop.stop());
    shutdown.register("idempotency-cleanup-loop", () => idempotencyCleanupLoop.stop());
    shutdown.register("database", () => db.close());

    return { db, loop, idempotencyCleanupLoop, readiness, reconciliation };
};

module.exports = { start };
