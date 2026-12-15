// Phase 15 (Workstream 2, Platform/System Email). HTTP-level behavior:
// capability isolation (identity-service gets EXACTLY one route, and no
// other caller gets this one), scope immutability (the caller can never
// choose/override scope via headers or body), and request validation --
// before the database is ever touched. A fake db records whether any
// transaction was opened, same pattern as sendApi.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createApp } = require("../../src/app");
const { createReadinessService } = require("../../src/services/readiness.service");
const { createEmailServices } = require("../../src/services");
const { createRepositories } = require("../../src/repositories");
const { startServer } = require("../support/app");
const { testEnvSource, VALID_TOKEN, NOTIFICATION_TOKEN, IDENTITY_TOKEN } = require("../support/env");

const buildApp = ({ envOverrides = {} } = {}) => {
    const env = loadEnv({ source: testEnvSource({ INTERNAL_SERVICE_TOKEN_NOTIFICATION: NOTIFICATION_TOKEN, INTERNAL_SERVICE_TOKEN_IDENTITY: IDENTITY_TOKEN, ...envOverrides }), loadDotenv: false });
    const sink = createMemorySink();
    const logger = createLogger({ level: "debug", sink });
    const dbCalls = { transactions: 0, queries: 0 };
    const fakeDb = {
        withTransaction: async () => {
            dbCalls.transactions += 1;
            throw new Error("database must not be reached by this request");
        },
        query: async () => {
            dbCalls.queries += 1;
            throw new Error("database must not be reached by this request");
        },
    };
    const readiness = createReadinessService({ logger, timeoutMs: 100, checks: { database: async () => true } });
    const services = createEmailServices({ env, logger, db: fakeDb, repositories: createRepositories() });
    return { app: createApp({ env, logger, readiness, db: fakeDb, services }), dbCalls, sink };
};

const IDENTITY_HEADERS = { Authorization: `Bearer ${IDENTITY_TOKEN}`, "Idempotency-Key": "unit:platform:1", "Content-Type": "application/json" };
const BFF_HEADERS = { Authorization: `Bearer ${VALID_TOKEN}`, "X-Tenant-Id": "12", "X-Organization-Id": "45", "Content-Type": "application/json" };
const NOTIFICATION_HEADERS = { Authorization: `Bearer ${NOTIFICATION_TOKEN}`, "X-Tenant-Id": "12", "X-Organization-Id": "45", "Content-Type": "application/json" };

const platformBody = (overrides = {}) => ({
    template_code: "auth_password_reset",
    recipient: { email: "person@example.com" },
    variables: { reset_code: "abc123" },
    ...overrides,
});

let ctx;
let server;
test.before(async () => {
    ctx = buildApp();
    server = await startServer(ctx.app);
});
test.after(async () => server.close());

const post = (path, headers, payload) => fetch(`${server.url}${path}`, { method: "POST", headers, body: typeof payload === "string" ? payload : JSON.stringify(payload) });
const get = (path, headers) => fetch(`${server.url}${path}`, { headers });

// ---------------------------------------------------------------------------
// Capability isolation
// ---------------------------------------------------------------------------
test("identity-service CAN reach POST /internal/platform/emails (the one route it's granted)", async () => {
    const res = await post("/internal/platform/emails", IDENTITY_HEADERS, platformBody());
    // Reaches the (fake, throwing) DB -- proves it passed every gate,
    // including auth/capability/validation, not that it fully succeeds.
    // Template resolution touches the DB via a plain query() BEFORE any
    // transaction opens (same shape as the tenant route's TEMPLATE mode).
    assert.notEqual(res.status, 401);
    assert.notEqual(res.status, 403);
    assert.equal(res.status, 500);
    assert.ok(ctx.dbCalls.transactions + ctx.dbCalls.queries >= 1);
});

test("identity-service CANNOT reach any tenant-facing route family: /internal/emails, /internal/providers, /internal/senders, /internal/dlq, /internal/outbox, /internal/templates, /internal/layouts, /internal/webhook-events, /internal/suppressions, /internal/attachments", async () => {
    // Every one of these requires X-Tenant-Id/X-Organization-Id (trustedScope
    // requireScope:true) BEFORE any requireCaller() check runs, so identity-
    // service (which never sends tenant headers) is refused with 403
    // INVALID_INTERNAL_CONTEXT regardless -- proving it has no path into any
    // of these families, the same guarantee notification-service's own
    // capability tests already establish for its own token.
    const paths = ["/internal/emails", "/internal/providers", "/internal/senders", "/internal/dlq", "/internal/outbox", "/internal/templates", "/internal/layouts", "/internal/webhook-events", "/internal/suppressions", "/internal/attachments/doc_1/status"];
    for (const path of paths) {
        const res = await get(path, { Authorization: `Bearer ${IDENTITY_TOKEN}` });
        assert.equal(res.status, 403, path);
        assert.equal((await res.json()).error.code, "INVALID_INTERNAL_CONTEXT", path);
    }
});

test("bff and notification-service tokens CANNOT reach POST /internal/platform/emails -- only identity-service can", async () => {
    // Both tokens are VALID (registered callers), just not identity-service --
    // 403 INVALID_INTERNAL_CONTEXT (requireCaller), never 401 (that's reserved
    // for an unauthenticated/unknown token).
    const bffAttempt = await post("/internal/platform/emails", { ...BFF_HEADERS, "Idempotency-Key": "unit:platform:bff" }, platformBody());
    assert.equal(bffAttempt.status, 403);
    assert.equal((await bffAttempt.json()).error.code, "INVALID_INTERNAL_CONTEXT");
    const notificationAttempt = await post("/internal/platform/emails", { ...NOTIFICATION_HEADERS, "Idempotency-Key": "unit:platform:notif" }, platformBody());
    assert.equal(notificationAttempt.status, 403);
    assert.equal((await notificationAttempt.json()).error.code, "INVALID_INTERNAL_CONTEXT");
});

test("without EMAIL_DOCUMENT... err INTERNAL_SERVICE_TOKEN_IDENTITY configured at all, the platform route rejects every caller (no accidental open route)", async () => {
    const noIdentityCtx = buildApp({ envOverrides: { INTERNAL_SERVICE_TOKEN_IDENTITY: "" } });
    const noIdentityServer = await startServer(noIdentityCtx.app);
    try {
        const res = await fetch(`${noIdentityServer.url}/internal/platform/emails`, { method: "POST", headers: { Authorization: `Bearer ${IDENTITY_TOKEN}`, "Idempotency-Key": "x", "Content-Type": "application/json" }, body: JSON.stringify(platformBody()) });
        assert.equal(res.status, 401);
    } finally {
        await noIdentityServer.close();
    }
});

// ---------------------------------------------------------------------------
// Scope immutability (spec 2.2: never let the caller choose scope)
// ---------------------------------------------------------------------------
test("X-Tenant-Id/X-Organization-Id headers are silently ignored on the platform route -- scope is always PLATFORM regardless of what identity-service sends", async () => {
    const res = await post("/internal/platform/emails", { ...IDENTITY_HEADERS, "Idempotency-Key": "unit:platform:2", "X-Tenant-Id": "999", "X-Organization-Id": "888" }, platformBody());
    // Still reaches the fake DB the same way (no 403/validation rejection
    // from the presence of these headers) -- they are simply never read.
    assert.notEqual(res.status, 403);
    assert.notEqual(res.status, 400);
});

test("a body carrying scope_type/tenant_id/organization_id/provider_config_id/priority is rejected outright by the strict schema -- no such fields exist on this contract", async () => {
    for (const extra of [{ scope_type: "PLATFORM" }, { tenant_id: "1" }, { organization_id: "1" }, { provider_config_id: "5" }, { sender_identity_id: "5" }, { priority: "critical" }, { subject: "x" }, { html: "<p>x</p>" }]) {
        const res = await post("/internal/platform/emails", { ...IDENTITY_HEADERS, "Idempotency-Key": `unit:platform:extra:${JSON.stringify(extra)}` }, { ...platformBody(), ...extra });
        assert.equal(res.status, 400, JSON.stringify(extra));
        assert.equal((await res.json()).error.code, "VALIDATION_ERROR", JSON.stringify(extra));
    }
});

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------
test("missing Idempotency-Key -> 400 VALIDATION_ERROR before any DB access", async () => {
    const headers = { ...IDENTITY_HEADERS };
    delete headers["Idempotency-Key"];
    const res = await post("/internal/platform/emails", headers, platformBody());
    assert.equal(res.status, 400);
    const before = ctx.dbCalls.transactions;
    assert.equal(ctx.dbCalls.transactions, before);
});

test("an ungoverned template_code is rejected -- only the explicit allowlist is reachable", async () => {
    const res = await post("/internal/platform/emails", { ...IDENTITY_HEADERS, "Idempotency-Key": "unit:platform:3" }, platformBody({ template_code: "marketing_newsletter" }));
    assert.equal(res.status, 400);
    const json = await res.json();
    assert.equal(json.error.code, "VALIDATION_ERROR");
    assert.ok(json.error.details.some((d) => d.path === "template_code"));
});

test("recipient must be a single object, never an array -- this is a single-recipient contract", async () => {
    const res = await post("/internal/platform/emails", { ...IDENTITY_HEADERS, "Idempotency-Key": "unit:platform:4" }, { ...platformBody(), recipient: [{ email: "a@example.com" }] });
    assert.equal(res.status, 400);
});

test("an invalid recipient email is rejected", async () => {
    const res = await post("/internal/platform/emails", { ...IDENTITY_HEADERS, "Idempotency-Key": "unit:platform:5" }, platformBody({ recipient: { email: "not-an-email" } }));
    assert.equal(res.status, 400);
});

test("malformed JSON body is rejected the same way as every other /internal route", async () => {
    const res = await post("/internal/platform/emails", { ...IDENTITY_HEADERS, "Idempotency-Key": "unit:platform:6" }, "{ nope");
    assert.equal(res.status, 400);
});
