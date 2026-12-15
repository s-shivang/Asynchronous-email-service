const test = require("node:test");
const assert = require("node:assert/strict");
const { createProviderThrottleService } = require("../../src/services/providerThrottle.service");

const logger = { warn: () => {}, info: () => {}, error: () => {} };
const env = { REDIS_KEY_PREFIX: "triostack:email:test", EMAIL_RATE_LIMIT_REDIS_TIMEOUT_MS: 100, EMAIL_PROVIDER_CONCURRENCY_SAFETY_TTL_MS: 120000 };

// A minimal in-memory stand-in for the handful of raw commands
// providerThrottle.service.js actually issues (incr/decr/pexpire) --
// sufficient to prove the concurrency-gate logic without a real Redis.
const fakeRedis = () => {
    const store = new Map();
    return {
        incr: async (key) => {
            const next = (store.get(key) || 0) + 1;
            store.set(key, next);
            return next;
        },
        decr: async (key) => {
            const next = (store.get(key) || 0) - 1;
            store.set(key, next);
            return next;
        },
        pexpire: async () => 1,
        eval: async () => [1, "999999"], // rate dimension: always allowed unless a test overrides it
        _store: store,
    };
};

test("no max_concurrency and no max_per_minute configured -> always allowed, release is a no-op", async () => {
    const svc = createProviderThrottleService({ env, logger, redisClient: fakeRedis() });
    const result = await svc.acquire({ providerConfigId: "p1", maxConcurrency: null, maxPerMinute: null });
    assert.equal(result.allowed, true);
    await assert.doesNotReject(result.release());
});

test("no redisClient wired -> degraded, always allowed even with limits configured", async () => {
    const svc = createProviderThrottleService({ env, logger, redisClient: null });
    const result = await svc.acquire({ providerConfigId: "p1", maxConcurrency: 2, maxPerMinute: 10 });
    assert.equal(result.allowed, true);
});

test("max_concurrency: the (N+1)th concurrent acquire is throttled; releasing one frees a slot for the next", async () => {
    const redis = fakeRedis();
    const svc = createProviderThrottleService({ env, logger, redisClient: redis });
    const maxConcurrency = 2;

    const first = await svc.acquire({ providerConfigId: "p2", maxConcurrency, maxPerMinute: null });
    const second = await svc.acquire({ providerConfigId: "p2", maxConcurrency, maxPerMinute: null });
    assert.equal(first.allowed, true);
    assert.equal(second.allowed, true);

    const third = await svc.acquire({ providerConfigId: "p2", maxConcurrency, maxPerMinute: null });
    assert.equal(third.allowed, false);
    assert.ok(third.retryAfterMs > 0);

    // A throttled acquire must not have leaked a permanently-held slot.
    await first.release();
    const fourth = await svc.acquire({ providerConfigId: "p2", maxConcurrency, maxPerMinute: null });
    assert.equal(fourth.allowed, true);

    await second.release();
    await fourth.release();
});

test("max_concurrency is scoped per provider_config_id -- a busy provider never throttles a different one", async () => {
    const redis = fakeRedis();
    const svc = createProviderThrottleService({ env, logger, redisClient: redis });
    const busy = await svc.acquire({ providerConfigId: "busy-provider", maxConcurrency: 1, maxPerMinute: null });
    assert.equal(busy.allowed, true);
    const other = await svc.acquire({ providerConfigId: "other-provider", maxConcurrency: 1, maxPerMinute: null });
    assert.equal(other.allowed, true);
    await busy.release();
    await other.release();
});

test("max_per_minute: a disallowed rate check throttles before ever touching the concurrency counter", async () => {
    const redis = fakeRedis();
    redis.eval = async () => [0, "0"]; // rate limiter always says "no"
    let incrCalled = false;
    redis.incr = async (key) => {
        incrCalled = true;
        return 1;
    };
    const svc = createProviderThrottleService({ env, logger, redisClient: redis });
    const result = await svc.acquire({ providerConfigId: "p3", maxConcurrency: 5, maxPerMinute: 10 });
    assert.equal(result.allowed, false);
    assert.equal(incrCalled, false);
});

test("a concurrency-check error degrades to allowed (never blocks a send because Redis hiccuped)", async () => {
    const redis = fakeRedis();
    redis.incr = async () => { throw new Error("ECONNRESET"); };
    const svc = createProviderThrottleService({ env, logger, redisClient: redis });
    const result = await svc.acquire({ providerConfigId: "p4", maxConcurrency: 3, maxPerMinute: null });
    assert.equal(result.allowed, true);
});
