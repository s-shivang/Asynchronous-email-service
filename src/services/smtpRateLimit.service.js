// Global SMTP sending rate limit across all worker instances and all priority
// queues (email-critical, email-transactional, email-bulk).
//
// Uses the shared Redis token bucket (redisRateLimiter.js) keyed on one global
// bucket so a burst of bulk mail and transactional mail share the same
// upstream SMTP throughput cap. If Redis is temporarily unavailable, the
// limiter fails open (degraded: true) so email delivery is not stalled.
const { createRateLimiter } = require("./redisRateLimiter");

/**
 * @param {{ env: object, logger: object, redisClient?: object|null }} deps
 */
const createSmtpRateLimitService = ({ env, logger, redisClient = null }) => {
    const limiter = createRateLimiter({
        logger,
        redisClient,
        timeoutMs: env.EMAIL_RATE_LIMIT_REDIS_TIMEOUT_MS,
        degradedEvent: "smtp_rate_limit.degraded",
    });

    /**
     * Attempt to consume 1 send token from the global SMTP bucket.
     * @returns {Promise<{ allowed: boolean, degraded: boolean, retryAfterMs: number }>}
     */
    const consume = async () => {
        if (!env.EMAIL_SMTP_RATE_LIMIT_ENABLED) {
            return { allowed: true, degraded: false, retryAfterMs: 0 };
        }

        const key = `${env.REDIS_KEY_PREFIX}:smtp:global:minute`;
        const result = await limiter.consume({
            key,
            capacity: env.EMAIL_SMTP_RATE_LIMIT_BURST,
            refillPerMinute: env.EMAIL_SMTP_RATE_LIMIT_PER_MINUTE,
        });

        if (result.degraded) {
            logger.warn("smtp_rate_limit.skipped_degraded");
            return { allowed: true, degraded: true, retryAfterMs: 0 };
        }
        if (!result.allowed) {
            logger.warn("smtp_rate_limit.exceeded", { retryAfterMs: result.retryAfterMs });
            return { allowed: false, degraded: false, retryAfterMs: result.retryAfterMs };
        }

        return { allowed: true, degraded: false, retryAfterMs: 0 };
    };

    return { consume };
};

module.exports = { createSmtpRateLimitService };
