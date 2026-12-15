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
const { createSmtpTransport } = require("../providers/smtp/smtp.transportFactory");
const { createSmtpAdapter } = require("../providers/smtp/smtp.adapter");
const { createSmtpEmailExecutor } = require("../execution/smtpEmailExecutor");
const { createSmtpRateLimitService } = require("../services/smtpRateLimit.service");
const { QUEUE_NAMES, JOB_NAMES } = require("../config/queues");
const { withTimeout } = require("../utils/withTimeout");

/**
 * email-bulk-worker: dedicated process for bulk email campaigns.
 * Runs a chunk dispatcher loop and consumes the `email-bulk` BullMQ queue
 * (`send-bulk-chunk` creates normal email rows; `send-email` delivers them
 * using the same SMTP pipeline and global SMTP rate limit).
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
    const smtpTransport = createSmtpTransport({ env });
    const smtpAdapter = createSmtpAdapter({ env, transport: smtpTransport });
    const smtpRateLimitService = createSmtpRateLimitService({ env, logger, redisClient: redis.client });
    const smtpExecutor = createSmtpEmailExecutor({ env, logger, db, smtpAdapter, smtpRateLimitService });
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
    shutdown.register("smtp-transport", () => {
        smtpTransport.close();
        return Promise.resolve();
    });
    shutdown.register("bulk-queue-connection", () => bulkQueueConnection.close());
    shutdown.register("queues", () => queues.closeAll());
    shutdown.register("redis", () => redis.close());
    shutdown.register("database", () => db.close());

    return { db, redis, queues, dispatchLoop, worker: bulkWorkerHandle, readiness, workerId, dispatcherId, smtpTransport };
};

module.exports = { start };
