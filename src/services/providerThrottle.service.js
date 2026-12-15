// Layer B -- per-provider send throttling (Phase 13, general per-tenant
// rate limiting spec). Layer A (tenantRateLimit.service.js) limits how fast
// a tenant/organization may get emails ADMITTED into the system; this layer
// separately limits how fast the WORKER may actually invoke one provider's
// SMTP account, scoped by provider_config_id -- so a fleet of tenants
// legitimately sharing one provider config can never overwhelm it even if
// admission is fast (spec: "This prevents your SMTP account from being
// overwhelmed even if API admission is fast").
//
// Both `max_concurrency` and `max_per_minute` are opt-in per provider
// config (NULL = unlimited, see migration 010) -- most configs pay zero
// Redis cost. Same Redis-optional posture as Layer A: see
// redisRateLimiter.js's doc comment. Called from smtpEmailExecutor.js
// AFTER provider/sender resolution but BEFORE the submission-started
// marker, so a throttled attempt classifies as an ordinary RETRYABLE_FAILURE
// (reuses the existing retry/backoff/DLQ-on-exhaustion machinery exactly
// like a transient SMTP error -- never a new, parallel recovery path).
const { withTimeout } = require("../utils/withTimeout");
const { createRateLimiter } = require("./redisRateLimiter");

const DEGRADED_LOG_INTERVAL_MS = 10000;
// A throttled-on-concurrency attempt has no natural "tokens remaining"
// countdown (unlike the rate limiter) -- retry soon, not on a fixed backoff,
// since some other in-flight send for this provider may finish any moment.
const CONCURRENCY_RETRY_MS = 2000;

/**
 * @param {{ env: object, logger: object, redisClient?: object|null }} deps
 */
const createProviderThrottleService = ({ env, logger, redisClient = null }) => {
    const rateLimiter = createRateLimiter({ logger, redisClient, timeoutMs: env.EMAIL_RATE_LIMIT_REDIS_TIMEOUT_MS, degradedEvent: "provider_throttle.degraded" });

    let lastDegradedLoggedAt = 0;
    const logDegraded = (error, meta) => {
        const now = Date.now();
        if (now - lastDegradedLoggedAt < DEGRADED_LOG_INTERVAL_MS) return;
        lastDegradedLoggedAt = now;
        logger.warn("provider_throttle.degraded", { ...meta, error: error ? { message: error.message } : undefined, note: "Redis unavailable for provider concurrency throttling; send allowed through" });
    };

    /**
     * @param {{ providerConfigId: string|number, maxConcurrency?: number|null, maxPerMinute?: number|null }} params
     * @returns {Promise<{ allowed: boolean, retryAfterMs?: number, release: () => Promise<void> }>}
     */
    const acquire = async ({ providerConfigId, maxConcurrency, maxPerMinute }) => {
        const noop = { allowed: true, release: async () => {} };
        if (!maxConcurrency && !maxPerMinute) return noop;
        if (!redisClient) {
            logDegraded(null, { providerConfigId, reason: "no_redis_client" });
            return noop;
        }

        if (maxPerMinute) {
            const rateKey = `${env.REDIS_KEY_PREFIX}:throttle:${providerConfigId}:minute`;
            const rateResult = await rateLimiter.consume({ key: rateKey, capacity: maxPerMinute, refillPerMinute: maxPerMinute });
            if (!rateResult.degraded && !rateResult.allowed) {
                return { allowed: false, retryAfterMs: rateResult.retryAfterMs, release: async () => {} };
            }
        }

        if (maxConcurrency) {
            const concurrencyKey = `${env.REDIS_KEY_PREFIX}:throttle:${providerConfigId}:concurrency`;
            try {
                const current = await withTimeout(redisClient.incr(concurrencyKey), env.EMAIL_RATE_LIMIT_REDIS_TIMEOUT_MS, "provider concurrency incr");
                // Safety valve, not a sliding window: if a worker crashes
                // between incr() and release(), this key must not leak the
                // slot forever. Only set on the FIRST holder to avoid
                // repeatedly resetting the TTL and defeating the safety net.
                if (current === 1) await redisClient.pexpire(concurrencyKey, env.EMAIL_PROVIDER_CONCURRENCY_SAFETY_TTL_MS);
                if (current > maxConcurrency) {
                    await redisClient.decr(concurrencyKey);
                    return { allowed: false, retryAfterMs: CONCURRENCY_RETRY_MS, release: async () => {} };
                }
            } catch (error) {
                logDegraded(error, { providerConfigId, reason: "concurrency_incr_failed" });
                return noop;
            }

            const release = async () => {
                try {
                    await redisClient.decr(concurrencyKey);
                } catch (error) {
                    logDegraded(error, { providerConfigId, reason: "concurrency_decr_failed" });
                }
            };
            return { allowed: true, release };
        }

        return noop;
    };

    return { acquire };
};

module.exports = { createProviderThrottleService };
