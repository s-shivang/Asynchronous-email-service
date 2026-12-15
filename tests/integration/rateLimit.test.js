// Phase 13: general per-tenant rate limiting (Layer A -- admission throttle
// on POST /internal/emails). Exercises the REAL email-api role against real
// Docker Postgres + Redis, including the fail-open guarantee when Redis is
// unavailable. INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const { createShutdownController } = require("../../src/utils/gracefulShutdown");
const { getRole } = require("../../src/roles");
const { testEnvSource, VALID_TOKEN } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";

const TABLES = ["email_status_transitions", "email_idempotency_keys", "email_outbox", "email_delivery_attempts", "email_recipients", "email_messages"];
const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });

let env;
let db;

const H = (overrides = {}) => ({
    Authorization: `Bearer ${VALID_TOKEN}`,
    "X-Tenant-Id": "500",
    "X-Organization-Id": "501",
    "Content-Type": "application/json",
    ...overrides,
});
const payload = () => ({
    recipients: [{ type: "to", email: "customer@example.com" }],
    subject: "Hi",
    html: "<p>hi</p>",
    priority: "transactional",
});
let keySeq = 0;
const key = (label) => `itest-rate:${label}:${Date.now()}:${(keySeq += 1)}`;
const post = async (url, headers, body) => {
    const res = await fetch(`${url}/internal/emails`, { method: "POST", headers, body: JSON.stringify(body ?? {}) });
    return { status: res.status, headers: res.headers, json: await res.json() };
};

test.before(async () => {
    if (!enabled) return;
    env = loadEnv({ source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, PORT: "0" }), loadDotenv: false });
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
});
test.after(async () => {
    if (!enabled) return;
    await db.close();
});

const startApi = async (envOverrides) => {
    const roleEnv = loadEnv({
        source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, PORT: "0", REDIS_KEY_PREFIX: `triostack:email:itest-rate:${Date.now()}:${Math.random().toString(36).slice(2)}`, ...envOverrides }),
        loadDotenv: false,
    });
    const shutdown = createShutdownController({ logger, timeoutMs: 10000, exit: () => {} });
    const api = await getRole("email-api").start({ env: roleEnv, logger, shutdown });
    return { url: `http://127.0.0.1:${api.server.address().port}`, shutdown, env: roleEnv };
};

test("EMAIL_TENANT_RATE_LIMIT_ENABLED=false (default) -> unlimited admission, no 429s regardless of volume", { skip }, async () => {
    const api = await startApi({ EMAIL_TENANT_RATE_LIMIT_ENABLED: "false" });
    try {
        const results = await Promise.all(Array.from({ length: 15 }, () => post(api.url, H({ "Idempotency-Key": key("disabled") }), payload())));
        assert.ok(results.every((r) => r.status === 202), JSON.stringify(results.map((r) => r.status)));
    } finally {
        await api.shutdown.shutdown("test");
    }
});

test("burst exceeded -> 429 EMAIL_RATE_LIMITED with Retry-After; requests within budget still succeed", { skip }, async () => {
    const api = await startApi({ EMAIL_TENANT_RATE_LIMIT_ENABLED: "true", EMAIL_TENANT_RATE_LIMIT_BURST: "5", EMAIL_TENANT_RATE_LIMIT_PER_MINUTE: "60" });
    try {
        const results = [];
        for (let i = 0; i < 8; i += 1) {
            results.push(await post(api.url, H({ "Idempotency-Key": key(`burst-${i}`) }), payload()));
        }
        const statuses = results.map((r) => r.status);
        assert.equal(statuses.filter((s) => s === 202).length, 5, JSON.stringify(statuses));
        const throttled = results.filter((r) => r.status === 429);
        assert.equal(throttled.length, 3);
        for (const r of throttled) {
            assert.equal(r.json.error.code, "EMAIL_RATE_LIMITED");
            assert.equal(r.json.success, false);
            assert.ok(Number(r.headers.get("retry-after")) >= 1);
        }
    } finally {
        await api.shutdown.shutdown("test");
    }
});

test("rate limiting is scoped per (tenant_id, organization_id) -- a throttled tenant never affects a different tenant/org", { skip }, async () => {
    const api = await startApi({ EMAIL_TENANT_RATE_LIMIT_ENABLED: "true", EMAIL_TENANT_RATE_LIMIT_BURST: "2", EMAIL_TENANT_RATE_LIMIT_PER_MINUTE: "60" });
    try {
        const tenantA = H({ "X-Tenant-Id": "510", "X-Organization-Id": "511" });
        const tenantB = H({ "X-Tenant-Id": "520", "X-Organization-Id": "521" });

        await post(api.url, { ...tenantA, "Idempotency-Key": key("a1") }, payload());
        await post(api.url, { ...tenantA, "Idempotency-Key": key("a2") }, payload());
        const aThrottled = await post(api.url, { ...tenantA, "Idempotency-Key": key("a3") }, payload());
        assert.equal(aThrottled.status, 429);

        // Tenant B has its own untouched budget.
        const bFirst = await post(api.url, { ...tenantB, "Idempotency-Key": key("b1") }, payload());
        const bSecond = await post(api.url, { ...tenantB, "Idempotency-Key": key("b2") }, payload());
        assert.equal(bFirst.status, 202);
        assert.equal(bSecond.status, 202);
    } finally {
        await api.shutdown.shutdown("test");
    }
});

test("Redis unavailable -> tenant admission throttle fails OPEN, acceptance still commits (durable acceptance takes priority)", { skip }, async () => {
    const api = await startApi({ EMAIL_TENANT_RATE_LIMIT_ENABLED: "true", EMAIL_TENANT_RATE_LIMIT_BURST: "1", EMAIL_TENANT_RATE_LIMIT_PER_MINUTE: "1", REDIS_URL: "redis://127.0.0.1:1", STARTUP_DEPENDENCY_TIMEOUT_MS: "500", READINESS_CHECK_TIMEOUT_MS: "300" });
    try {
        // Burst is 1, but Redis is unreachable -- every request should still
        // be admitted (fail open), never throttled by a Redis outage.
        const results = await Promise.all(Array.from({ length: 5 }, () => post(api.url, H({ "X-Tenant-Id": "530", "X-Organization-Id": "531", "Idempotency-Key": key("redis-down") }), payload())));
        assert.ok(results.every((r) => r.status === 202), JSON.stringify(results.map((r) => r.status)));
    } finally {
        await api.shutdown.shutdown("test");
    }
});

test("test-send's own daily cap (RATE_LIMITED) is unaffected -- distinct error code from the tenant admission throttle (EMAIL_RATE_LIMITED)", { skip }, async () => {
    // Sanity check that the two throttles remain independently identifiable
    // machine-readably (spec: caller must be able to tell them apart).
    const { ERROR_CODES } = require("../../src/errors/errorCodes");
    assert.notEqual(ERROR_CODES.RATE_LIMITED, ERROR_CODES.EMAIL_RATE_LIMITED);
    assert.equal(ERROR_CODES.EMAIL_RATE_LIMITED.status, 429);
    assert.equal(ERROR_CODES.RATE_LIMITED.status, 429);
});
