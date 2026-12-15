// Generic Redis-backed token bucket, shared by tenantRateLimit.service.js
// (Layer A: per-tenant admission) and providerThrottle.service.js (Layer B:
// per-provider send throttling) -- one atomic primitive, never
// reimplemented per call site.
//
// Deliberately NOT a hard dependency: every call site treats a Redis error
// or missing client as "degraded" (allow the request through) rather than
// blocking. This is the explicit architectural choice for this service --
// Redis down must never destroy transactional-email availability
// (see docs/architecture.md's "PostgreSQL is authoritative" invariant,
// already applied the same way to readiness/outbox publishing). A dynamic
// abuse throttle is valuable defense-in-depth; it must never become a
// second way for Redis to take email-api out of rotation.
const { withTimeout } = require("../utils/withTimeout");

const DEGRADED_LOG_INTERVAL_MS = 10000;

// KEYS[1] = bucket key
// ARGV[1] = capacity (max tokens / burst)
// ARGV[2] = refill tokens per millisecond
// ARGV[3] = now (ms, epoch)
// ARGV[4] = cost (tokens this call consumes)
// ARGV[5] = key TTL in ms (bucket is inert -- and safe to expire -- once it
//           would have fully refilled anyway)
// Returns { allowed (0/1), tokens remaining AFTER this call }.
const TOKEN_BUCKET_SCRIPT = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_per_ms = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])
local ttl_ms = tonumber(ARGV[5])

local data = redis.call("HMGET", key, "tokens", "ts")
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil or ts == nil then
    tokens = capacity
    ts = now
end

local elapsed = now - ts
if elapsed < 0 then elapsed = 0 end
tokens = math.min(capacity, tokens + elapsed * refill_per_ms)

local allowed = 0
if tokens >= cost then
    tokens = tokens - cost
    allowed = 1
end

redis.call("HMSET", key, "tokens", tostring(tokens), "ts", tostring(now))
redis.call("PEXPIRE", key, ttl_ms)

return { allowed, tostring(tokens) }
`;

/**
 * @param {{ logger: object, redisClient: object|null, timeoutMs: number, degradedEvent?: string }} deps
 *   redisClient  a raw ioredis client (or any object exposing `.eval`); null/undefined
 *                means "no Redis wired for this process" -- always degraded/allow.
 */
const createRateLimiter = ({ logger, redisClient, timeoutMs, degradedEvent = "rate_limit.degraded" }) => {
    let lastDegradedLoggedAt = 0;
    const logDegraded = (error, meta) => {
        const now = Date.now();
        if (now - lastDegradedLoggedAt < DEGRADED_LOG_INTERVAL_MS) return;
        lastDegradedLoggedAt = now;
        logger.warn(degradedEvent, { ...meta, error: error ? { message: error.message } : undefined, note: "Redis unavailable for rate limiting; request allowed through (durable acceptance/degraded protection takes priority)" });
    };

    /**
     * @param {{ key: string, capacity: number, refillPerMinute: number, cost?: number }} params
     * @returns {Promise<{ allowed: boolean, degraded: boolean, remaining: number, retryAfterMs: number }>}
     */
    const consume = async ({ key, capacity, refillPerMinute, cost = 1 }) => {
        if (!redisClient) {
            logDegraded(null, { key, reason: "no_redis_client" });
            return { allowed: true, degraded: true, remaining: capacity, retryAfterMs: 0 };
        }

        const refillPerMs = refillPerMinute / 60000;
        const now = Date.now();
        // Enough for the bucket to fully refill from empty, plus slack --
        // an idle key expiring is equivalent to it being reset to full,
        // which is exactly correct for a token bucket.
        const ttlMs = Math.ceil(capacity / Math.max(refillPerMs, 1e-9)) + 60000;

        try {
            const [allowedRaw, tokensRaw] = await withTimeout(redisClient.eval(TOKEN_BUCKET_SCRIPT, 1, key, capacity, refillPerMs, now, cost, ttlMs), timeoutMs, "rate limit check");
            const allowed = Number(allowedRaw) === 1;
            const remaining = Number(tokensRaw);
            const retryAfterMs = allowed ? 0 : Math.max(0, Math.ceil((cost - remaining) / refillPerMs));
            return { allowed, degraded: false, remaining, retryAfterMs };
        } catch (error) {
            logDegraded(error, { key });
            return { allowed: true, degraded: true, remaining: capacity, retryAfterMs: 0 };
        }
    };

    return { consume };
};

module.exports = { createRateLimiter, TOKEN_BUCKET_SCRIPT };
