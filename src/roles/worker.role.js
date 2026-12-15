const crypto = require("crypto");
const os = require("os");
const { createDatabase } = require("../db");
const { createRedisConnection } = require("../queue/connection");
const { createQueueRegistry } = require("../queue/queueFactory");
const { createWorker } = require("../queue/workerFactory");
const { createReadinessService } = require("../services/readiness.service");
const { createEmailWorkerService } = require("../services/emailWorker.service");
const { createDeliveryAttemptService } = require("../services/deliveryAttempt.service");
const { createProviderRegistry } = require("../providers/provider.registry");
const { createTransportCache } = require("../providers/smtp/smtp.transportFactory");
const { createSmtpEmailExecutor } = require("../execution/smtpEmailExecutor");
const { createProviderThrottleService } = require("../services/providerThrottle.service");
const { QUEUE_NAMES } = require("../config/queues");
const { withTimeout } = require("../utils/withTimeout");

/**
 * email-worker: consumes email-critical and email-transactional.
 *
 * Phase 4 wires a real execution adapter: `resolveExecutor` returns one
 * shared smtpEmailExecutor instance for every job. This is safe to share --
 * unlike a hypothetical executor bound to one tenant's credentials at
 * construction time, this executor resolves the provider config + sender
 * identity from the EMAIL'S OWN tenant_id/organization_id inside execute(),
 * every call, via providerSelection.service.js. No credential is ever bound
 * at construction time. A transport cache (bounded by
 * EMAIL_PROVIDER_TRANSPORT_CACHE_SIZE) is shared across the whole role so
 * repeated sends for the same provider config reuse one SMTP connection
 * instead of opening a new one per message. See
 * docs/phase-4-smtp-provider.md "Execution boundary".
 *
 * email-bulk is deliberately NOT consumed here -- Workstream 5 gave it its
 * own dedicated process (email-bulk-worker, bulkWorker.role.js) with its
 * own, deliberately lower concurrency, so a large bulk campaign can never
 * compete with critical/transactional for THIS process's worker slots.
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

    // Phase 13 (SMTP host SSRF policy): env/logger let the transport cache
    // enforce the real destination policy (private-network block, port
    // allowlist) before ever creating a transport -- see
    // smtpDestinationPolicy.js and smtp.transportFactory.js.
    const transportCache = createTransportCache({ maxSize: env.EMAIL_PROVIDER_TRANSPORT_CACHE_SIZE, env, logger });
    const providerRegistry = createProviderRegistry({ transportCache, env, logger });
    // Phase 13: per-provider send throttling shares the same readiness-only
    // `redis` connection above (quick, non-blocking INCR/EVAL commands --
    // never handed to a BullMQ Worker) -- best-effort only, see
    // providerThrottle.service.js for why a Redis outage degrades to "no
    // throttle" rather than stalling delivery.
    const providerThrottleService = createProviderThrottleService({ env, logger, redisClient: redis.client });
    const smtpExecutor = createSmtpEmailExecutor({ env, logger, db, providerRegistry, providerThrottleService });
    // Every queue/tenant/org context resolves to the same executor instance;
    // it decides per-message whether it can actually execute (a message
    // with no valid provider/sender in ITS OWN scope returns a
    // PERMANENT_FAILURE outcome from execute(), never a silent skip).
    const resolveExecutor = () => smtpExecutor;

    const emailWorkerService = createEmailWorkerService({ logger, db, deliveryAttemptService, workerId, resolveExecutor });

    // Each BullMQ Worker gets its OWN dedicated Redis connection, never one
    // shared with another Worker (or with `redis`/`queues` above, which stay
    // reserved for readiness). BullMQ's own Worker.close() closes the
    // connection object it was given; two Workers sharing one connection
    // would race to close the same client and throw "Connection is closed"
    // during shutdown. `redis`/`queues` above are used only for the
    // readiness ping, never handed to a Worker.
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

    // Close order: workers first (each closes its own dedicated connection),
    // then the shared SMTP transports, then the shared readiness
    // connection/queues, then the database. No secret ever appears in a
    // shutdown log line -- transportCache.closeAll() never logs config.
    shutdown.register("workers", () => Promise.all(workerHandles.map((handle) => handle.close())));
    shutdown.register("smtp-transports", () => {
        transportCache.closeAll();
        return Promise.resolve();
    });
    shutdown.register("queues", () => queues.closeAll());
    shutdown.register("redis", () => redis.close());
    shutdown.register("database", () => db.close());

    return { db, redis, queues, workers: workerHandles, readiness, workerId, emailWorkerService, providerRegistry, transportCache };
};

module.exports = { start };
