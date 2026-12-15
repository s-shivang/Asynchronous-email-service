// HTTP-level behaviour of /internal/emails that must hold BEFORE the
// database is touched: validation, missing Idempotency-Key, raw-send caller
// policy, malformed ids, production hiding of /internal/context. A fake db
// records whether any transaction was opened.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createApp } = require("../../src/app");
const { createReadinessService } = require("../../src/services/readiness.service");
const { createEmailServices } = require("../../src/services");
const { createRepositories } = require("../../src/repositories");
const { startServer } = require("../support/app");
const { testEnvSource, VALID_TOKEN } = require("../support/env");

const buildApp = ({ envOverrides = {}, repositories } = {}) => {
    const env = loadEnv({ source: testEnvSource(envOverrides), loadDotenv: false });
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
    const services = createEmailServices({ env, logger, db: fakeDb, repositories: repositories || createRepositories() });
    return { app: createApp({ env, logger, readiness, db: fakeDb, services }), dbCalls, sink };
};

const HEADERS = {
    Authorization: `Bearer ${VALID_TOKEN}`,
    "X-Tenant-Id": "12",
    "X-Organization-Id": "45",
    "Idempotency-Key": "unit:send:1",
    "Content-Type": "application/json",
};
const body = () => ({
    event_code: "payment.received",
    template_code: "payment_received",
    recipients: [{ type: "to", email: "customer@example.com" }],
    data: { customer_name: "Rahul" },
    priority: "transactional",
});

let ctx;
let server;
test.before(async () => {
    ctx = buildApp();
    server = await startServer(ctx.app);
});
test.after(async () => server.close());

const post = (path, headers, payload) => fetch(`${server.url}${path}`, { method: "POST", headers, body: typeof payload === "string" ? payload : JSON.stringify(payload) });

test("missing Idempotency-Key -> 400 VALIDATION_ERROR before any DB access", async () => {
    const headers = { ...HEADERS };
    delete headers["Idempotency-Key"];
    const res = await post("/internal/emails", headers, body());
    assert.equal(res.status, 400);
    const json = await res.json();
    assert.equal(json.error.code, "VALIDATION_ERROR");
    assert.equal(json.error.details[0].header, "idempotency-key");
    assert.equal(ctx.dbCalls.transactions, 0);
});

test("oversized Idempotency-Key -> 403 INVALID_INTERNAL_CONTEXT (header contract)", async () => {
    const res = await post("/internal/emails", { ...HEADERS, "Idempotency-Key": "k".repeat(201) }, body());
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "INVALID_INTERNAL_CONTEXT");
    assert.equal(ctx.dbCalls.transactions, 0);
});

test("invalid bodies -> 400 with per-field details, DB untouched", async () => {
    const cases = [
        [{ ...body(), recipients: [] }, "recipients"],
        [{ ...body(), recipients: [{ type: "to", email: "not-an-email" }] }, "recipients.0.email"],
        [{ ...body(), recipients: [{ type: "reply", email: "a@b.co" }] }, "recipients.0.type"],
        [{ ...body(), priority: "bulk" }, "priority"],
        [{ ...body(), event_code: "BAD CODE" }, "event_code"],
        [{ ...body(), template_code: "Bad-Code" }, "template_code"],
        [{ ...body(), data: { pad: "x".repeat(70000) } }, "data"],
        [{ ...body(), tenant_id: "99" }, "tenant_id"],
        [{ ...body(), password: "hunter2" }, "password"],
    ];
    for (const [payload, path] of cases) {
        const res = await post("/internal/emails", HEADERS, payload);
        assert.equal(res.status, 400, path);
        const json = await res.json();
        assert.equal(json.error.code, "VALIDATION_ERROR", path);
        assert.ok(json.error.details.some((d) => d.path === path || d.path.startsWith(path)), `${path}: ${JSON.stringify(json.error.details)}`);
        assert.ok(!JSON.stringify(json).includes("hunter2"));
    }
    const tooMany = { ...body(), recipients: Array.from({ length: 51 }, (_, i) => ({ type: "to", email: `r${i}@example.com` })) };
    assert.equal((await post("/internal/emails", HEADERS, tooMany)).status, 400);
    const malformed = await post("/internal/emails", HEADERS, "{ nope");
    assert.equal(malformed.status, 400);
    const notObject = await post("/internal/emails", HEADERS, [1, 2]);
    assert.equal(notObject.status, 400);
    assert.equal(ctx.dbCalls.transactions, 0);
    assert.equal(ctx.dbCalls.queries, 0);
});

test("raw content is refused (422) when EMAIL_RAW_SEND_CALLERS excludes the caller, before the DB", async () => {
    const restricted = buildApp({ envOverrides: { EMAIL_RAW_SEND_CALLERS: "other-caller" } });
    const restrictedServer = await startServer(restricted.app);
    try {
        const raw = { recipients: [{ type: "to", email: "a@example.com" }], subject: "Hello", text: "hi" };
        const res = await fetch(`${restrictedServer.url}/internal/emails`, {
            method: "POST",
            headers: HEADERS,
            body: JSON.stringify(raw),
        });
        assert.equal(res.status, 422);
        assert.equal((await res.json()).error.code, "UNPROCESSABLE");
        assert.equal(restricted.dbCalls.transactions, 0);
    } finally {
        await restrictedServer.close();
    }
});

test("a valid request reaches the database layer (and a DB failure is a clean 500)", async () => {
    // Phase 7: a TEMPLATE-mode body now resolves template_code via a plain
    // db.query() BEFORE the transaction (spec §43, "reject before queueing
    // where practical") -- so this fake db's first touch is a query, not a
    // transaction; either way the request must still fail cleanly as 500,
    // never leak the raw "database must not be reached" message.
    const res = await post("/internal/emails", HEADERS, body());
    assert.equal(res.status, 500);
    const json = await res.json();
    assert.equal(json.error.code, "INTERNAL_ERROR");
    assert.ok(!JSON.stringify(json).includes("database must not"));
    assert.ok(ctx.dbCalls.transactions + ctx.dbCalls.queries >= 1);
});

test("GET/cancel with a malformed id -> 404 without touching the DB; cancel body validated", async () => {
    const queriesBefore = ctx.dbCalls.queries;
    const get = await fetch(`${server.url}/internal/emails/not-an-id`, { headers: HEADERS });
    assert.equal(get.status, 404);
    assert.equal((await get.json()).error.code, "NOT_FOUND");
    const cancel = await post("/internal/emails/0/cancel", HEADERS, {});
    assert.equal(cancel.status, 404);
    const badBody = await post("/internal/emails/5/cancel", HEADERS, { reason: 5 });
    assert.equal(badBody.status, 400);
    assert.equal(ctx.dbCalls.queries, queriesBefore);
});

test("scope headers are still mandatory on the email routes (auth first, then scope)", async () => {
    const noAuth = await post("/internal/emails", { "Content-Type": "application/json", "Idempotency-Key": "k" }, body());
    assert.equal(noAuth.status, 401);
    const noScope = await post("/internal/emails", { Authorization: HEADERS.Authorization, "Idempotency-Key": "k", "Content-Type": "application/json" }, body());
    assert.equal(noScope.status, 403);
    assert.equal((await noScope.json()).error.code, "INVALID_INTERNAL_CONTEXT");
});

test("/internal/context is hidden in production", async () => {
    const prod = buildApp({ envOverrides: { NODE_ENV: "production" } });
    const prodServer = await startServer(prod.app);
    try {
        const res = await fetch(`${prodServer.url}/internal/context`, { headers: HEADERS });
        assert.equal(res.status, 404);
        // ...while the email API stays mounted
        const email = await fetch(`${prodServer.url}/internal/emails/abc`, { headers: HEADERS });
        assert.equal(email.status, 404);
        assert.equal((await email.json()).error.code, "NOT_FOUND");
    } finally {
        await prodServer.close();
    }
    const dev = await fetch(`${server.url}/internal/context`, { headers: HEADERS });
    assert.equal(dev.status, 200);
});

test("template data is not written to logs", async () => {
    ctx.sink.lines.length = 0;
    await post("/internal/emails", HEADERS, { ...body(), data: { customer_name: "SENSITIVE-NAME-XYZ", card_last4: "4242" } });
    assert.ok(!ctx.sink.text().includes("SENSITIVE-NAME-XYZ"));
});

const get = (path, headers) => fetch(`${server.url}${path}`, { headers });

test("bff token is authorized for retained internal route families", async () => {
    for (const path of [
        "/internal/emails",
        "/internal/dlq",
        "/internal/outbox",
        "/internal/templates",
        "/internal/bulk-jobs",
        "/internal/email-delivery/summary",
    ]) {
        const res = await get(path, HEADERS);
        assert.notEqual(res.status, 403, path);
    }
});

test("removed enterprise routes are unmounted (404 even with valid bff credentials)", async () => {
    for (const path of [
        "/internal/providers",
        "/internal/senders",
        "/internal/layouts",
        "/internal/webhook-events",
        "/internal/suppressions",
        "/internal/attachments",
        "/internal/platform/emails",
    ]) {
        const res = await get(path, HEADERS);
        assert.equal(res.status, 404, path);
    }
});
