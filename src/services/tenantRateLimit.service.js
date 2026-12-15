// Layer A -- admission-time per-tenant rate limiting (security/abuse
// throttle, NOT a commercial/billing quota; see AppError.emailRateLimited's
// doc comment). Scoped to (tenant_id, organization_id) -- never a single
// global limiter, so one compromised/misbehaving tenant can never starve
// every other tenant's send capacity (spec: "Do not use one global limiter").
//
// Checked as the FIRST thing in emailAcceptance.service.js#accept, before
// template resolution, suppression checks, or the idempotency reservation --
// a throttled request must cost nothing else. Redis is optional: see
// redisRateLimiter.js's doc comment for why a Redis outage degrades to
// "no throttle" rather than blocking durable PostgreSQL acceptance. Hard
// request constraints (recipient maximums, payload size, etc.) are enforced
// by validateBody() before this service ever runs, so they remain in effect
// even while Redis is down.
const { AppError } = require("../errors/AppError");
const { createRateLimiter } = require("./redisRateLimiter");

/**
 * @param {{ env: object, logger: object, redisClient?: object|null }} deps
 */
const createTenantRateLimitService = ({ env, logger, redisClient = null }) => {
    const limiter = createRateLimiter({ logger, redisClient, timeoutMs: env.EMAIL_RATE_LIMIT_REDIS_TIMEOUT_MS, degradedEvent: "tenant_rate_limit.degraded" });

    /**
     * @throws {AppError} EMAIL_RATE_LIMITED (429, Retry-After) when the tenant/organization has exceeded its admission rate.
     */
    const enforce = async ({ tenantId, organizationId }) => {
        if (!env.EMAIL_TENANT_RATE_LIMIT_ENABLED) return;

        const key = `${env.REDIS_KEY_PREFIX}:rate:${tenantId}:${organizationId}:minute`;
        const result = await limiter.consume({ key, capacity: env.EMAIL_TENANT_RATE_LIMIT_BURST, refillPerMinute: env.EMAIL_TENANT_RATE_LIMIT_PER_MINUTE });

        if (result.degraded) {
            logger.warn("tenant_rate_limit.skipped_degraded", { tenantId, organizationId });
            return;
        }
        if (!result.allowed) {
            const retryAfterSeconds = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
            logger.warn("tenant_rate_limit.exceeded", { tenantId, organizationId, retryAfterSeconds });
            throw AppError.emailRateLimited("Email sending rate limit exceeded for this tenant/organization", { retryAfterSeconds });
        }
    };

    return { enforce };
};

module.exports = { createTenantRateLimitService };
