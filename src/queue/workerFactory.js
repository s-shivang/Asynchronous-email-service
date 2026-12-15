const { Worker } = require("bullmq");
const { ALL_QUEUE_NAMES } = require("../config/queues");

/**
 * Worker options are pure so they can be unit-tested; createWorker wires a
 * BullMQ Worker with lifecycle logging.
 */
const buildWorkerOptions = ({ env, connection, concurrency, limiter }) => ({
    connection,
    prefix: env.REDIS_KEY_PREFIX,
    concurrency: concurrency ?? env.EMAIL_WORKER_CONCURRENCY,
    autorun: false,
    ...(limiter ? { limiter } : {}),
});

/**
 * @param {{ env: object, logger: object, connection: { client: object }, queueName: string,
 *           processor: (job: object) => Promise<unknown>, concurrency?: number, limiter?: object,
 *           WorkerImpl?: typeof Worker }} deps
 */
const createWorker = ({ env, logger, connection, queueName, processor, concurrency, limiter, WorkerImpl = Worker }) => {
    if (!ALL_QUEUE_NAMES.includes(queueName)) throw new Error(`Unknown queue "${queueName}"`);
    if (typeof processor !== "function") throw new Error("processor must be a function");

    const worker = new WorkerImpl(queueName, processor, buildWorkerOptions({ env, connection: connection.client, concurrency, limiter }));
    const log = logger.child({ queue: queueName });

    worker.on("completed", (job) => log.debug("worker.job-completed", { jobId: job.id }));
    worker.on("failed", (job, error) => log.warn("worker.job-failed", { jobId: job && job.id, error: { message: error.message } }));
    worker.on("error", (error) => log.error("worker.error", { error: { message: error.message, code: error.code } }));

    return {
        worker,
        // IMPORTANT: worker.run() (with autorun:false) resolves only once the
        // worker STOPS -- i.e. after close(). It must never be awaited here;
        // doing so would deadlock startup forever. Fire it and let it run in
        // the background; unexpected rejections are logged, not thrown, since
        // by the time run() rejects there is no longer a startup call stack
        // waiting to catch it.
        start: () => {
            worker.run().catch((error) => log.error("worker.run-failed", { error: { message: error.message } }));
        },
        close: () => worker.close(),
    };
};

module.exports = { buildWorkerOptions, createWorker };
