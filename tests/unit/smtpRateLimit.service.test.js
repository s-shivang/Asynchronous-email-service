const test = require("node:test");
const assert = require("node:assert/strict");
const { createSmtpRateLimitService } = require("../../src/services/smtpRateLimit.service");

const logger = { warn: () => {}, info: () => {}, error: () => {} };
const baseEnv = {
    REDIS_KEY_PREFIX: "triostack:email:test",
    EMAIL_RATE_LIMIT_REDIS_TIMEOUT_MS: 100,
    EMAIL_SMTP_RATE_LIMIT_ENABLED: true,
    EMAIL_SMTP_RATE_LIMIT_PER_MINUTE: 60,
    EMAIL_SMTP_RATE_LIMIT_BURST: 2,
};

test("when disabled via EMAIL_SMTP_RATE_LIMIT_ENABLED=false, always allows without touching Redis", async () => {
    let called = false;
    const svc = createSmtpRateLimitService({
        env: { ...baseEnv, EMAIL_SMTP_RATE_LIMIT_ENABLED: false },
        logger,
        redisClient: { eval: async () => { called = true; return [1, "0"]; } },
    });
    const res = await svc.consume();
    assert.deepEqual(res, { allowed: true, degraded: false, retryAfterMs: 0 });
    assert.equal(called, false);
});

test("when redisClient is missing or throws, fails open with degraded=true", async () => {
    const noRedis = createSmtpRateLimitService({ env: baseEnv, logger, redisClient: null });
    assert.deepEqual(await noRedis.consume(), { allowed: true, degraded: true, retryAfterMs: 0 });

    const brokenRedis = createSmtpRateLimitService({
        env: baseEnv,
        logger,
        redisClient: { eval: async () => { throw new Error("ECONNRESET"); } },
    });
    assert.deepEqual(await brokenRedis.consume(), { allowed: true, degraded: true, retryAfterMs: 0 });
});

test("enforces global Redis bucket across all calls and exposes retryAfterMs when exceeded", async () => {
    let seenKey;
    let tokens = 2;
    const redis = {
        eval: async (_script, _numKeys, key) => {
            seenKey = key;
            if (tokens > 0) {
                tokens -= 1;
                return [1, String(tokens)];
            }
            return [0, "0"];
        },
    };

    const svc = createSmtpRateLimitService({ env: baseEnv, logger, redisClient: redis });
    assert.equal((await svc.consume()).allowed, true);
    assert.equal((await svc.consume()).allowed, true);
    const blocked = await svc.consume();
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.degraded, false);
    assert.equal(blocked.retryAfterMs, 1000);
    assert.equal(seenKey, "triostack:email:test:smtp:global:minute");
});
