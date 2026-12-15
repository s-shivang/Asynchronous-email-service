const crypto = require("crypto");
const os = require("os");
const { createDatabase } = require("../db");
const { createMigrationReadinessCheck } = require("../db/migrationReadiness");
const { createRedisConnection } = require("../queue/connection");
const { createQueueRegistry } = require("../queue/queueFactory");
const { createWorker } = require("../queue/workerFactory");
const { createReadinessService } = require("../services/readiness.service");
const { createPollingLoop } = require("../utils/pollingLoop");
const { createBulkChunkDispatcherService } = require("../services/bulkChunkDispatcher.service");
const { createBulkChunkWorkerService } = require("../services/bulkChunkWorker.service");
const { createEmailWorkerService } = require("../services/emailWorker.service");
const { createDeliveryAttemptService } = require("../services/deliveryAttempt.service");
const { createProviderRegistry } = require("../providers/provider.registry");
const { createTransportCache } = require("../providers/smtp/smtp.transportFactory");
const { createSmtpEmailExecutor } = require("../execution/smtpEmailExecutor");
const { createProviderThrottleService } = require("../services/providerThrottle.service");
const { QUEUE_NAMES, JOB_NAMES } = require("../config/queues");
const { withTimeout } = require("../utils/withTimeout");

/**
 * email-bulk-worker (Workstream 5): a dedicated process for bulk email,
 * deliberately separate from email-worker (critical/transactional) and
 * email-outbox -- fairness (spec: "bulk must have lower resource priority",
 * "500,000 marketing emails must never delay a password reset") is achieved
 * structurally, by running bulk work in its own OS process with its own
 * bounded concurrency (EMAIL_BULK_WORKER_CONCURRENCY, default 5 -- well
 * below EMAIL_WORKER_CONCURRENCY's default 10) and its own Redis
 * connections, never competing with critical/transactional for the SAME
 * process's event loop or connection pool.
 *
 * Two responsibilities, one process:
 *   1. The chunk DISPATCHER (bulkChunkDispatcher.service.js) -- a polling
 *      loop, structurally identical to email-outbox's own loop, claiming
 *      QUEUED email_bulk_chunks and publishing them onto the "email-bulk"
 *      BullMQ queue as `send-bulk-chunk` jobs.
 *   2. A BullMQ Worker consuming that SAME "email-bulk" queue, which
 *      actually carries TWO job kinds:
 *        - `send-bulk-chunk`: bulkChunkWorkerService.processJob -- for each
 *          still-PENDING recipient in the chunk, calls
 *          emailAcceptanceService.accept() (creating a REAL, ordinary
 *          email_messages/email_recipients/email_outbox row, priority
 *          'bulk', queue_name 'email-bulk').
 *        - `send-email`: the OUTBOX publisher (email-outbox role, already
 *          running, completely unmodified) picks up exactly those new
 *          outbox rows and publishes THIS job kind onto the same queue --
 *          handled here by the exact same createEmailWorkerService used by
 *          email-worker for critical/transactional, so provider execution,
 *          retry classification, and DLQ routing for a bulk-originated
 *          email are 100% the same code path as any other email, never a
 *          bulk-specific reimplementation.
 */
const start = async ({ env, logger, shutdown }) => {
    const workerId = `bulk-worker:${os.hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;

    const db = createDatabase({ env, logger });
    await withTimeout(db.ping(env.STARTUP_DEPENDENCY_TIMEOUT_MS), env.STARTUP_DEPENDENCY_TIMEOUT_MS, "database startup check");
    logger.info("database.ready");

    const redis = createRedisConnection({ env, logger, name: "bulk-worker" });
    const queues = createQueueRegistry({ env, logger, connection: redis });
    try {
        await redis.connect();
        await queues.init();
    } catch (error) {
        logger.warn("redis.unavailable-at-startup", { error: { message: error.message }, note: "bulk worker will reconnect automatically" });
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

    const dispatcherId = `bulk-dispatcher:${os.hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;
    const dispatcher = createBulkChunkDispatcherService({ env, logger, db, queues, dispatcherId });
    const dispatchLoop = createPollingLoop({ name: "bulk-chunk-dispatcher", intervalMs: env.EMAIL_BULK_CHUNK_POLL_INTERVAL_MS, logger, onTick: () => dispatcher.tick() });
    dispatchLoop.start();

    const bulkChunkWorkerService = createBulkChunkWorkerService({ env, logger, db });

    const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db });
    const transportCache = createTransportCache({ maxSize: env.EMAIL_PROVIDER_TRANSPORT_CACHE_SIZE, env, logger });
    const providerRegistry = createProviderRegistry({ transportCache, env, logger });
    const providerThrottleService = createProviderThrottleService({ env, logger, redisClient: redis.client });
    const smtpExecutor = createSmtpEmailExecutor({ env, logger, db, providerRegistry, providerThrottleService });
    const emailWorkerService = createEmailWorkerService({ logger, db, deliveryAttemptService, workerId, resolveExecutor: () => smtpExecutor });

    const bulkQueueConnection = createRedisConnection({ env, logger, name: "worker-bulk" });
    await bulkQueueConnection.connect().catch((error) => logger.warn("redis.unavailable-at-startup", { connection: "worker-bulk", error: { message: error.message } }));

    const processor = (job) => {
        if (job.name === JOB_NAMES.SEND_BULK_CHUNK) return bulkChunkWorkerService.processJob(job);
        if (job.name === JOB_NAMES.SEND_EMAIL) return emailWorkerService.processJob(job);
        logger.warn("bulk_worker.unknown_job_name", { jobName: job.name, jobId: job.id });
        return Promise.resolve();
    };

    const bulkWorkerHandle = createWorker({
        env,
        logger,
        connection: bulkQueueConnection,
        queueName: QUEUE_NAMES.BULK,
        processor,
        concurrency: env.EMAIL_BULK_WORKER_CONCURRENCY,
    });
    bulkWorkerHandle.start();

    logger.info("bulk_worker.started", { workerId, dispatcherId, queue: QUEUE_NAMES.BULK, concurrency: env.EMAIL_BULK_WORKER_CONCURRENCY });

    shutdown.register("bulk-chunk-dispatcher-loop", () => dispatchLoop.stop());
    shutdown.register("bulk-worker", () => bulkWorkerHandle.close());
    shutdown.register("smtp-transports", () => {
        transportCache.closeAll();
        return Promise.resolve();
    });
    shutdown.register("bulk-queue-connection", () => bulkQueueConnection.close());
    shutdown.register("queues", () => queues.closeAll());
    shutdown.register("redis", () => redis.close());
    shutdown.register("database", () => db.close());

    return { db, redis, queues, dispatchLoop, worker: bulkWorkerHandle, readiness, workerId, dispatcherId, providerRegistry, transportCache };
};

module.exports = { start };
