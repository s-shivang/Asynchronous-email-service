const { describeUrl } = require("../logging/redaction");

/**
 * ioredis options for a connection shared with BullMQ.
 *  - maxRetriesPerRequest: null   required by BullMQ
 *  - enableOfflineQueue: false    commands fail fast while disconnected, so
 *                                 the outbox publisher can leave rows PENDING
 *                                 instead of piling commands into memory
 *  - lazyConnect: true            the process decides when to connect and
 *                                 can report a failure instead of crashing
 * NOTE: ioredis `keyPrefix` is deliberately NOT used -- BullMQ forbids it.
 * Namespacing is done with BullMQ's own `prefix` (see config/queues.js) and
 * the key() helper for any non-queue key.
 */
const buildRedisOptions = (env, { name = "main" } = {}) => ({
    maxRetriesPerRequest: null,
    enableOfflineQueue: false,
    enableReadyCheck: true,
    lazyConnect: true,
    connectionName: `${env.SERVICE_NAME}:${env.PROCESS_ROLE}:${name}`,
    retryStrategy: (times) => Math.min(times * 200, 5000),
    reconnectOnError: () => true,
});

/** Namespaced key for non-BullMQ usage (future idempotency caches, locks). */
const key = (env, ...parts) => [env.REDIS_KEY_PREFIX, ...parts].join(":");

const describeRedis = (env) => describeUrl(env.REDIS_URL);

module.exports = { buildRedisOptions, key, describeRedis };
