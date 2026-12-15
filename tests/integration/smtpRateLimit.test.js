// Global SMTP sending rate limit (Redis Lua token bucket shared across all
// workers and queues). INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createRedisConnection } = require("../../src/queue/connection");
const { createSmtpRateLimitService } = require("../../src/services/smtpRateLimit.service");
const { testEnvSource } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";

const env = enabled
    ? loadEnv({
          source: testEnvSource({
              DATABASE_URL: process.env.DATABASE_URL,
              REDIS_URL: process.env.REDIS_URL,
              REDIS_KEY_PREFIX: `triostack:email:itest-smtp-rate:${Date.now()}`,
              EMAIL_SMTP_RATE_LIMIT_ENABLED: "true",
              EMAIL_SMTP_RATE_LIMIT_BURST: "3",
              EMAIL_SMTP_RATE_LIMIT_PER_MINUTE: "1",
          }),
          loadDotenv: false,
      })
    : null;

const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });
let redis;

test.before(async () => {
    if (!enabled) return;
    redis = createRedisConnection({ env, logger, name: "itest-smtp-rate" });
    await redis.connect();
    const staleKeys = await redis.client.keys(`${env.REDIS_KEY_PREFIX}:*`);
    if (staleKeys.length) await redis.client.del(...staleKeys);
});

test.after(async () => {
    if (!enabled) return;
    await redis.close();
});

test("real Redis enforces global SMTP burst limit across separate worker service instances", { skip }, async () => {
    const workerA = createSmtpRateLimitService({ env, logger, redisClient: redis.client });
    const workerB = createSmtpRateLimitService({ env, logger, redisClient: redis.client });

    assert.equal((await workerA.consume()).allowed, true);
    assert.equal((await workerB.consume()).allowed, true);
    assert.equal((await workerA.consume()).allowed, true);

    const fourth = await workerB.consume();
    assert.equal(fourth.allowed, false);
    assert.equal(fourth.degraded, false);
    assert.ok(fourth.retryAfterMs > 0);
});

test("real Redis client errors fail open (degraded=true) so Redis unavailability never blocks SMTP delivery", { skip }, async () => {
    const downEnv = loadEnv({
        source: testEnvSource({
            REDIS_URL: "redis://127.0.0.1:1",
            REDIS_KEY_PREFIX: "triostack:email:itest-smtp-rate-down",
            EMAIL_SMTP_RATE_LIMIT_ENABLED: "true",
            EMAIL_RATE_LIMIT_REDIS_TIMEOUT_MS: "100",
        }),
        loadDotenv: false,
    });
    const svc = createSmtpRateLimitService({ env: downEnv, logger, redisClient: null });
    const res = await svc.consume();
    assert.deepEqual(res, { allowed: true, degraded: true, retryAfterMs: 0 });
});
