// Layer A/B shared primitive. Full token-bucket math (real Lua execution)
// is covered by the integration suite against real Redis
// (tests/integration/rateLimit.test.js) -- this file exercises the
// architecturally load-bearing property that MUST hold without a real
// Redis: Redis down (or never configured) degrades to "allow", never
// blocks. See redisRateLimiter.js's doc comment.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRateLimiter } = require("../../src/services/redisRateLimiter");

const logger = { warn: () => {}, info: () => {}, error: () => {} };

test("no redisClient at all -> always allowed, marked degraded, never throws", async () => {
    const limiter = createRateLimiter({ logger, redisClient: null, timeoutMs: 100 });
    const result = await limiter.consume({ key: "k1", capacity: 10, refillPerMinute: 60 });
    assert.equal(result.allowed, true);
    assert.equal(result.degraded, true);
});

test("redisClient.eval throws -> fail OPEN (allowed), never propagates the error", async () => {
    const redisClient = { eval: async () => { throw new Error("ECONNREFUSED"); } };
    const limiter = createRateLimiter({ logger, redisClient, timeoutMs: 100 });
    const result = await limiter.consume({ key: "k2", capacity: 10, refillPerMinute: 60 });
    assert.equal(result.allowed, true);
    assert.equal(result.degraded, true);
});

test("redisClient.eval hangs past timeoutMs -> fail OPEN, not a hung request", async () => {
    const redisClient = { eval: () => new Promise(() => {}) }; // never resolves
    const limiter = createRateLimiter({ logger, redisClient, timeoutMs: 20 });
    const result = await limiter.consume({ key: "k3", capacity: 10, refillPerMinute: 60 });
    assert.equal(result.allowed, true);
    assert.equal(result.degraded, true);
});

test("a healthy client is consulted with the expected script arguments (numkeys=1, the given key)", async () => {
    let seenArgs;
    const redisClient = {
        eval: async (...args) => {
            seenArgs = args;
            return [1, "9"];
        },
    };
    const limiter = createRateLimiter({ logger, redisClient, timeoutMs: 100 });
    const result = await limiter.consume({ key: "email:rate:12:45:minute", capacity: 100, refillPerMinute: 300 });
    assert.equal(result.allowed, true);
    assert.equal(result.degraded, false);
    assert.equal(result.remaining, 9);
    const [, numkeys, key] = seenArgs;
    assert.equal(numkeys, 1);
    assert.equal(key, "email:rate:12:45:minute");
});

test("disallowed result computes a positive retryAfterMs from the remaining-tokens deficit", async () => {
    // capacity 60, refill 60/min = 1 token/sec = 1/1000 token/ms. Script
    // reports 0 tokens remaining after a rejected cost-1 attempt ->
    // retryAfterMs = ceil((1 - 0) / (1/1000)) = 1000ms.
    const redisClient = { eval: async () => [0, "0"] };
    const limiter = createRateLimiter({ logger, redisClient, timeoutMs: 100 });
    const result = await limiter.consume({ key: "k4", capacity: 60, refillPerMinute: 60 });
    assert.equal(result.allowed, false);
    assert.equal(result.retryAfterMs, 1000);
});
