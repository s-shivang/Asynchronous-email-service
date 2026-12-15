const test = require("node:test");
const assert = require("node:assert/strict");
const { createTenantRateLimitService } = require("../../src/services/tenantRateLimit.service");

const logger = { warn: () => {}, info: () => {}, error: () => {} };
const baseEnv = { EMAIL_TENANT_RATE_LIMIT_ENABLED: true, EMAIL_TENANT_RATE_LIMIT_PER_MINUTE: 300, EMAIL_TENANT_RATE_LIMIT_BURST: 100, REDIS_KEY_PREFIX: "triostack:email:test", EMAIL_RATE_LIMIT_REDIS_TIMEOUT_MS: 100 };

test("disabled (EMAIL_TENANT_RATE_LIMIT_ENABLED=false) -> never touches Redis, always resolves", async () => {
    let touched = false;
    const redisClient = { eval: async () => { touched = true; return [1, "1"]; } };
    const svc = createTenantRateLimitService({ env: { ...baseEnv, EMAIL_TENANT_RATE_LIMIT_ENABLED: false }, logger, redisClient });
    await svc.enforce({ tenantId: "1", organizationId: "2" });
    assert.equal(touched, false);
});

test("enabled + no redisClient (Redis not wired for this process) -> degraded, request allowed through", async () => {
    const svc = createTenantRateLimitService({ env: baseEnv, logger, redisClient: null });
    await assert.doesNotReject(svc.enforce({ tenantId: "1", organizationId: "2" }));
});

test("enabled + Redis reports allowed -> resolves without throwing", async () => {
    const redisClient = { eval: async () => [1, "50"] };
    const svc = createTenantRateLimitService({ env: baseEnv, logger, redisClient });
    await assert.doesNotReject(svc.enforce({ tenantId: "1", organizationId: "2" }));
});

test("enabled + Redis reports disallowed -> throws AppError EMAIL_RATE_LIMITED (429) with a positive retryAfterSeconds", async () => {
    const redisClient = { eval: async () => [0, "0"] };
    const svc = createTenantRateLimitService({ env: baseEnv, logger, redisClient });
    await assert.rejects(
        svc.enforce({ tenantId: "1", organizationId: "2" }),
        (error) => {
            assert.equal(error.code, "EMAIL_RATE_LIMITED");
            assert.equal(error.status, 429);
            assert.ok(error.retryAfterSeconds >= 1);
            return true;
        }
    );
});

test("enabled + Redis error (e.g. connection refused) -> degraded, request allowed through, never throws", async () => {
    const redisClient = { eval: async () => { throw new Error("ECONNREFUSED"); } };
    const svc = createTenantRateLimitService({ env: baseEnv, logger, redisClient });
    await assert.doesNotReject(svc.enforce({ tenantId: "1", organizationId: "2" }));
});

test("the Redis key is scoped by BOTH tenant_id and organization_id (never a single global limiter)", async () => {
    const seenKeys = [];
    const redisClient = { eval: async (script, numkeys, key) => { seenKeys.push(key); return [1, "1"]; } };
    const svc = createTenantRateLimitService({ env: baseEnv, logger, redisClient });
    await svc.enforce({ tenantId: "1", organizationId: "2" });
    await svc.enforce({ tenantId: "1", organizationId: "3" });
    await svc.enforce({ tenantId: "9", organizationId: "2" });
    assert.equal(new Set(seenKeys).size, 3);
    assert.ok(seenKeys.every((k) => k.includes(":rate:") && k.endsWith(":minute")));
});
