// Phase 13: general per-tenant rate limiting (Layer B -- provider send
// throttling). Exercises the REAL Lua token-bucket script and REAL
// INCR/DECR concurrency semaphore against Docker Redis (the unit suite only
// proves this logic against a hand-written fake), plus the real
// max_concurrency/max_per_minute columns round-tripping through
// providerConfigService against Docker Postgres.
// INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const { createRedisConnection } = require("../../src/queue/connection");
const { createRepositories } = require("../../src/repositories");
const { createProviderConfigService } = require("../../src/services/providerConfig.service");
const { createProviderThrottleService } = require("../../src/services/providerThrottle.service");
const { createProviderRegistry } = require("../../src/providers/provider.registry");
const { createTransportCache } = require("../../src/providers/smtp/smtp.transportFactory");
const { testEnvSource } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";

const env = enabled ? loadEnv({ source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, REDIS_KEY_PREFIX: "triostack:email:itest-provider-throttle" }), loadDotenv: false }) : null;
const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });
const repositories = createRepositories();
const SCOPE = { tenantId: "930", organizationId: "931" };
const TABLES = ["email_sender_identities", "email_provider_configs"];

let db;
let redis;

test.before(async () => {
    if (!enabled) return;
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    redis = createRedisConnection({ env, logger, name: "itest-provider-throttle" });
    await redis.connect();
    const staleKeys = await redis.client.keys(`${env.REDIS_KEY_PREFIX}:*`);
    if (staleKeys.length) await redis.client.del(...staleKeys);
});
test.after(async () => {
    if (!enabled) return;
    await redis.close();
    await db.close();
});

test("max_concurrency and max_per_minute round-trip through create/update/getById against real Postgres", { skip }, async () => {
    const service = createProviderConfigService({ env, logger, db, repositories, providerRegistry: createProviderRegistry({ transportCache: createTransportCache() }), transportCache: createTransportCache() });
    const created = await service.create({
        scope: { ...SCOPE, actorType: "SERVICE" },
        body: { provider_code: "smtp", display_name: "Throttled provider", config: { host: "127.0.0.1", port: 1025, secure: false }, max_concurrency: 5, max_per_minute: 120 },
    });
    assert.equal(created.max_concurrency, 5);
    assert.equal(created.max_per_minute, 120);

    const fetched = await service.getById({ id: created.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId });
    assert.equal(fetched.max_concurrency, 5);
    assert.equal(fetched.max_per_minute, 120);

    const updated = await service.update({ id: created.id, scope: { ...SCOPE, actorType: "SERVICE" }, body: { max_concurrency: 10 } });
    assert.equal(updated.max_concurrency, 10);
    assert.equal(updated.max_per_minute, 120); // untouched field survives a partial update
});

test("a provider config with neither field set has max_concurrency/max_per_minute null (no limit, opt-in only)", { skip }, async () => {
    const service = createProviderConfigService({ env, logger, db, repositories, providerRegistry: createProviderRegistry({ transportCache: createTransportCache() }), transportCache: createTransportCache() });
    const created = await service.create({ scope: { ...SCOPE, actorType: "SERVICE" }, body: { provider_code: "smtp", display_name: "Unthrottled provider", config: { host: "127.0.0.1", port: 1025, secure: false } } });
    assert.equal(created.max_concurrency, null);
    assert.equal(created.max_per_minute, null);
});

test("real Redis: max_concurrency gates the (N+1)th concurrent acquire and release frees the slot", { skip }, async () => {
    const svc = createProviderThrottleService({ env, logger, redisClient: redis.client });
    const providerConfigId = `itest-concurrency-${Date.now()}`;

    const first = await svc.acquire({ providerConfigId, maxConcurrency: 2, maxPerMinute: null });
    const second = await svc.acquire({ providerConfigId, maxConcurrency: 2, maxPerMinute: null });
    assert.equal(first.allowed, true);
    assert.equal(second.allowed, true);

    const third = await svc.acquire({ providerConfigId, maxConcurrency: 2, maxPerMinute: null });
    assert.equal(third.allowed, false);
    assert.ok(third.retryAfterMs > 0);

    await first.release();
    const fourth = await svc.acquire({ providerConfigId, maxConcurrency: 2, maxPerMinute: null });
    assert.equal(fourth.allowed, true);

    await second.release();
    await fourth.release();
});

test("real Redis: max_per_minute (token bucket) throttles once the per-minute budget is exhausted", { skip }, async () => {
    const svc = createProviderThrottleService({ env, logger, redisClient: redis.client });
    const providerConfigId = `itest-rate-${Date.now()}`;

    const results = [];
    for (let i = 0; i < 5; i += 1) {
        results.push(await svc.acquire({ providerConfigId, maxConcurrency: null, maxPerMinute: 3 }));
    }
    const allowedCount = results.filter((r) => r.allowed).length;
    assert.equal(allowedCount, 3, JSON.stringify(results.map((r) => r.allowed)));
    assert.ok(results.filter((r) => !r.allowed).every((r) => r.retryAfterMs > 0));
});

test("real Redis: max_concurrency is isolated per provider_config_id", { skip }, async () => {
    const svc = createProviderThrottleService({ env, logger, redisClient: redis.client });
    const busyId = `itest-busy-${Date.now()}`;
    const otherId = `itest-other-${Date.now()}`;

    const busy = await svc.acquire({ providerConfigId: busyId, maxConcurrency: 1, maxPerMinute: null });
    assert.equal(busy.allowed, true);
    const busyAgain = await svc.acquire({ providerConfigId: busyId, maxConcurrency: 1, maxPerMinute: null });
    assert.equal(busyAgain.allowed, false);

    const other = await svc.acquire({ providerConfigId: otherId, maxConcurrency: 1, maxPerMinute: null });
    assert.equal(other.allowed, true);

    await busy.release();
    await other.release();
});
