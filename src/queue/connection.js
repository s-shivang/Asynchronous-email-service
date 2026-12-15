const IORedis = require("ioredis");
const { buildRedisOptions, describeRedis } = require("../config/redis");
const { withTimeout } = require("../utils/withTimeout");

const ERROR_LOG_INTERVAL_MS = 10000;

/**
 * One managed ioredis connection. BullMQ Queues share it; BullMQ Workers
 * duplicate it internally for their blocking commands (Phase 3).
 *
 * @param {{ env: object, logger: object, name?: string, RedisImpl?: typeof IORedis }} deps
 */
const createRedisConnection = ({ env, logger, name = "main", RedisImpl = IORedis }) => {
    const client = new RedisImpl(env.REDIS_URL, buildRedisOptions(env, { name }));
    let closed = false;
    let lastErrorLoggedAt = 0;

    client.on("error", (error) => {
        const now = Date.now();
        if (now - lastErrorLoggedAt >= ERROR_LOG_INTERVAL_MS) {
            lastErrorLoggedAt = now;
            logger.warn("redis.error", { connection: name, error: { message: error.message, code: error.code } });
        }
    });
    client.on("ready", () => logger.info("redis.ready", { connection: name }));
    client.on("reconnecting", () => logger.debug("redis.reconnecting", { connection: name }));
    client.on("end", () => logger.info("redis.end", { connection: name }));

    const connect = async (timeoutMs = env.STARTUP_DEPENDENCY_TIMEOUT_MS) => {
        if (client.status === "ready") return true;
        if (client.status === "wait") {
            await withTimeout(client.connect(), timeoutMs, "redis connect");
        } else {
            await withTimeout(
                new Promise((resolve, reject) => {
                    const onReady = () => {
                        client.off("error", onError);
                        resolve();
                    };
                    const onError = (error) => {
                        client.off("ready", onReady);
                        reject(error);
                    };
                    client.once("ready", onReady);
                    client.once("error", onError);
                }),
                timeoutMs,
                "redis connect"
            );
        }
        return true;
    };

    const ping = async (timeoutMs = env.READINESS_CHECK_TIMEOUT_MS) => {
        if (client.status !== "ready") throw new Error(`redis connection not ready (status=${client.status})`);
        const reply = await withTimeout(client.ping(), timeoutMs, "redis ping");
        if (reply !== "PONG") throw new Error("redis ping returned an unexpected reply");
        return true;
    };

    const close = async () => {
        if (closed) return;
        closed = true;
        if (client.status === "ready") {
            try {
                await withTimeout(client.quit(), 3000, "redis quit");
                return;
            } catch (error) {
                logger.warn("redis.quit-failed", { connection: name, error });
            }
        }
        client.disconnect();
    };

    logger.info("redis.configured", { connection: name, url: describeRedis(env), keyPrefix: env.REDIS_KEY_PREFIX });

    return {
        client,
        connect,
        ping,
        close,
        get status() {
            return client.status;
        },
        isClosed: () => closed,
    };
};

module.exports = { createRedisConnection };
