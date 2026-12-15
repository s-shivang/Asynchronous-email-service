const { Queue } = require("bullmq");
const { ALL_QUEUE_NAMES, buildQueueOptions } = require("../config/queues");
const { withTimeout } = require("../utils/withTimeout");

/**
 * Registry of the four BullMQ queues, sharing one managed Redis connection.
 * Phase 1 creates and verifies them; nothing calls add() until Phase 3's
 * outbox publisher -- there is deliberately no enqueue helper here yet.
 *
 * @param {{ env: object, logger: object, connection: { client: object, status: string }, QueueImpl?: typeof Queue }} deps
 */
const createQueueRegistry = ({ env, logger, connection, QueueImpl = Queue }) => {
    const queues = new Map();
    let closed = false;

    const get = (name) => {
        if (!ALL_QUEUE_NAMES.includes(name)) throw new Error(`Unknown queue "${name}"`);
        if (closed) throw new Error("queue registry is closed");
        if (!queues.has(name)) {
            const queue = new QueueImpl(name, buildQueueOptions(env, connection.client));
            queue.on("error", (error) => logger.warn("queue.error", { queue: name, error: { message: error.message, code: error.code } }));
            queues.set(name, queue);
        }
        return queues.get(name);
    };

    const all = () => ALL_QUEUE_NAMES.map(get);

    /** Instantiate all queues and wait until they can talk to Redis. */
    const init = async (timeoutMs = env.STARTUP_DEPENDENCY_TIMEOUT_MS) => {
        await withTimeout(Promise.all(all().map((queue) => queue.waitUntilReady())), timeoutMs, "queue init");
        logger.info("queues.ready", { queues: ALL_QUEUE_NAMES, prefix: env.REDIS_KEY_PREFIX });
        return true;
    };

    /** Readiness probe: connection ready and every queue answers. */
    const ping = async (timeoutMs = env.READINESS_CHECK_TIMEOUT_MS) => {
        if (connection.status !== "ready") throw new Error(`redis connection not ready (status=${connection.status})`);
        await withTimeout(Promise.all(all().map((queue) => queue.waitUntilReady())), timeoutMs, "queue ping");
        return true;
    };

    const closeAll = async () => {
        if (closed) return;
        closed = true;
        await Promise.all(Array.from(queues.values()).map((queue) => queue.close().catch((error) => logger.warn("queue.close-failed", { error }))));
        queues.clear();
        logger.info("queues.closed");
    };

    return { names: ALL_QUEUE_NAMES, get, all, init, ping, closeAll, isClosed: () => closed, size: () => queues.size };
};

module.exports = { createQueueRegistry };
