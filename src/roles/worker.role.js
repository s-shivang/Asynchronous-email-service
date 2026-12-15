const crypto = require("crypto");
const os = require("os");
const { createDatabase } = require("../db");
const { createRedisConnection } = require("../queue/connection");
const { createQueueRegistry } = require("../queue/queueFactory");
const { createWorker } = require("../queue/workerFactory");
const { createReadinessService } = require("../services/readiness.service");
const { createEmailWorkerService } = require("../services/emailWorker.service");
const { createDeliveryAttemptService } = require("../services/deliveryAttempt.service");
const { createSmtpTransport } = require("../providers/smtp/smtp.transportFactory");
const { createSmtpAdapter } = require("../providers/smtp/smtp.adapter");
const { createSmtpEmailExecutor } = require("../execution/smtpEmailExecutor");
const { createSmtpRateLimitService } = require("../services/smtpRateLimit.service");
const { QUEUE_NAMES } = require("../config/queues");
const { withTimeout } = require("../utils/withTimeout");

/**
 * email-worker: consumes email-critical and email-transactional queues and
 * sends emails through the centralized Nodemailer SMTP adapter.
 *
 * email-bulk is handled separately by email-bulk-worker (bulkWorker.role.js)
 * so large bulk campaigns cannot starve critical/transactional sends.
 */
const start = async ({ env, logger, shutdown }) => {
    const workerId = `worker:${os.hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`;

    const db = createDatabase({ env, logger });
    await withTimeout(db.ping(env.STARTUP_DEPENDENCY_TIMEOUT_MS), env.STARTUP_DEPENDENCY_TIMEOUT_MS, "database startup check");
    logger.info("database.ready");

    const redis = createRedisConnection({ env, logger, name: "worker" });
    const queues = createQueueRegistry({ env, logger, connection: redis });
    try {
        await redis.connect();
        await queues.init();
    } catch (error) {
        logger.warn("redis.unavailable-at-startup", { error: { message: error.message }, note: "worker will reconnect automatically" });
    }

    const readiness = createReadinessService({
        timeoutMs: env.READINESS_CHECK_TIMEOUT_MS,
        logger,
        checks: {
            database: () => db.ping(env.READINESS_CHECK_TIMEOUT_MS),
            redis: () => redis.ping(env.READINESS_CHECK_TIMEOUT_MS),
            queues: () => queues.ping(env.READINESS_CHECK_TIMEOUT_MS),
        },
    });

    const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db });
    const smtpTransport = createSmtpTransport({ env });
    const smtpAdapter = createSmtpAdapter({ env, transport: smtpTransport });
    const smtpRateLimitService = createSmtpRateLimitService({ env, logger, redisClient: redis.client });
    const smtpExecutor = createSmtpEmailExecutor({ env, logger, db, smtpAdapter, smtpRateLimitService });

    const emailWorkerService = createEmailWorkerService({
        logger,
        db,
        deliveryAttemptService,
        workerId,
        resolveExecutor: () => smtpExecutor,
    });

    // Each BullMQ Worker gets its own Redis connection because Worker.close()
    // closes the connection it was passed.
    const workerConnectionNames = ["worker-critical", "worker-transactional"];
    const workerConnections = workerConnectionNames.map((name) => createRedisConnection({ env, logger, name }));
    await Promise.all(
        workerConnections.map((connection, index) =>
            connection.connect().catch((error) => logger.warn("redis.unavailable-at-startup", { connection: workerConnectionNames[index], error: { message: error.message } }))
        )
    );

    const concurrencyFor = (override) => (override > 0 ? override : env.EMAIL_WORKER_CONCURRENCY);
    const workerHandles = [
        createWorker({
            env,
            logger,
            connection: workerConnections[0],
            queueName: QUEUE_NAMES.CRITICAL,
            processor: (job) => emailWorkerService.processJob(job),
            concurrency: concurrencyFor(env.EMAIL_CRITICAL_WORKER_CONCURRENCY),
        }),
        createWorker({
            env,
            logger,
            connection: workerConnections[1],
            queueName: QUEUE_NAMES.TRANSACTIONAL,
            processor: (job) => emailWorkerService.processJob(job),
            concurrency: concurrencyFor(env.EMAIL_TRANSACTIONAL_WORKER_CONCURRENCY),
        }),
    ];
    for (const handle of workerHandles) handle.start();
    logger.info("worker.started", {
        workerId,
        queues: [QUEUE_NAMES.CRITICAL, QUEUE_NAMES.TRANSACTIONAL],
        executionEnabled: true,
        provider: "smtp",
    });

    shutdown.register("workers", () => Promise.all(workerHandles.map((handle) => handle.close())));
    shutdown.register("smtp-transport", () => {
        smtpTransport.close();
        return Promise.resolve();
    });
    shutdown.register("worker-connections", () => Promise.all(workerConnections.map((c) => c.close())));
    shutdown.register("queues", () => queues.closeAll());
    shutdown.register("redis", () => redis.close());
    shutdown.register("database", () => db.close());

    return { db, redis, queues, workers: workerHandles, readiness, workerId, emailWorkerService, smtpTransport };
};

module.exports = { start };
