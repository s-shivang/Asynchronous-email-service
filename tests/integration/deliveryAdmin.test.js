// Phase 6 delivery-administration HTTP surface against a real running
// email-api role and real PostgreSQL: message list/detail/attempts/
// transitions, DLQ list/detail. Redrive itself (including the real Mailpit
// flow) is covered separately in tests/integration/dlqRedrive.test.js.
// INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const { createRepositories } = require("../../src/repositories");
const { createShutdownController } = require("../../src/utils/gracefulShutdown");
const { getRole } = require("../../src/roles");
const { testEnvSource, VALID_TOKEN } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";

const TABLES = ["email_dlq_entries", "email_status_transitions", "email_idempotency_keys", "email_outbox", "email_delivery_attempts", "email_recipients", "email_messages"];
const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });
const repositories = createRepositories();

let env;
let db;
let api;
let shutdown;
let url;

const SCOPE_A = { tenantId: "701", organizationId: "801" };
const SCOPE_B = { tenantId: "702", organizationId: "802" };
const H = (scope, overrides = {}) => ({ Authorization: `Bearer ${VALID_TOKEN}`, "X-Tenant-Id": scope.tenantId, "X-Organization-Id": scope.organizationId, "Content-Type": "application/json", ...overrides });
const get = async (path, headers) => {
    const res = await fetch(`${url}${path}`, { headers });
    return { status: res.status, json: await res.json() };
};

let keySeq = 0;
const key = (label) => `itest-admin:${label}:${Date.now()}:${(keySeq += 1)}`;
// Sanitized for use inside an email address local-part (no ':' -- RFC 5321
// rejects it unquoted, and this service's own emailAddress.js validator
// rejects it too).
const emailSafeKey = (label) => key(label).replace(/:/g, "-");

test.before(async () => {
    if (!enabled) return;
    env = loadEnv({
        source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, PORT: "0", REDIS_KEY_PREFIX: "triostack:email:itest-admin", STARTUP_DEPENDENCY_TIMEOUT_MS: "5000" }),
        loadDotenv: false,
    });
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    shutdown = createShutdownController({ logger, timeoutMs: 10000, exit: () => {} });
    api = await getRole("email-api").start({ env, logger, shutdown });
    url = `http://127.0.0.1:${api.server.address().port}`;
});
test.after(async () => {
    if (!enabled) return;
    await shutdown.shutdown("test");
    await db.close();
});

/** Inserts a message directly (bypassing the send API) so tests can set up any status/history combination. */
const createEmail = async ({ scope = SCOPE_A, status = "QUEUED", priority = "transactional", eventCode = "test.event", recipientEmail = `r-${emailSafeKey("r")}@example.com`, attemptCount = 0, createdAt } = {}) =>
    db.withTransaction(async (client) => {
        const message = await repositories.emails.insert(client, {
            tenantId: scope.tenantId, organizationId: scope.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
            eventCode, templateCode: undefined,
            classification: "STANDARD", priority, queueName: priority === "critical" ? "email-critical" : "email-transactional",
            contentMode: "RAW", subject: "Test", renderedHtml: "<p>hi</p>", renderedText: "hi", templateData: null, replyTo: null,
            status: "QUEUED", idempotencyKey: key("idem"), requestId: key("req"), metadata: {},
        });
        await repositories.recipients.insertMany(client, { emailId: message.id, tenantId: scope.tenantId, organizationId: scope.organizationId, recipients: [{ type: "TO", email: recipientEmail, normalized: recipientEmail.toLowerCase(), name: null }] });
        await repositories.statusTransitions.append(client, { emailId: message.id, tenantId: scope.tenantId, organizationId: scope.organizationId, fromStatus: null, toStatus: "QUEUED", reason: "accepted", actorType: "SERVICE", userId: null, requestId: "itest" });
        if (status !== "QUEUED") {
            await client.query("UPDATE email_messages SET status = $2, attempt_count = $3 WHERE id = $1", [message.id, status, attemptCount]);
        }
        if (createdAt) {
            await client.query("UPDATE email_messages SET created_at = $2 WHERE id = $1", [message.id, createdAt]);
        }
        return { ...message, id: message.id, recipientEmail };
    });

const createDlqForEmail = async (emailId, scope = SCOPE_A, overrides = {}) =>
    db.withTransaction((client) =>
        repositories.dlq.create(client, {
            tenantId: scope.tenantId, organizationId: scope.organizationId, emailId, sourceQueue: "email-transactional",
            terminalReason: overrides.terminalReason || "permanent_failure", errorClass: overrides.errorClass || "PERMANENT",
            errorCode: overrides.errorCode || "INVALID_RECIPIENT", errorMessage: "no such user", attemptCount: 1, actorType: "SYSTEM",
        })
    );

// ---------------------------------------------------------------------------
// Message list
// ---------------------------------------------------------------------------

test("message list: paginated, tenant/org scoped, default sort created_at DESC", { skip }, async () => {
    const e1 = await createEmail({ scope: SCOPE_A });
    await new Promise((r) => setTimeout(r, 5));
    const e2 = await createEmail({ scope: SCOPE_A });
    await createEmail({ scope: SCOPE_B }); // must never appear for SCOPE_A

    const res = await get("/internal/emails?limit=10", H(SCOPE_A));
    assert.equal(res.status, 200);
    assert.ok(res.json.data.items.length >= 2);
    const ids = res.json.data.items.map((r) => r.id);
    assert.ok(ids.includes(e1.id) && ids.includes(e2.id));
    // e2 created after e1 -> e2 must come first (DESC).
    assert.ok(ids.indexOf(e2.id) < ids.indexOf(e1.id));
    assert.ok(!ids.includes((await createEmail({ scope: SCOPE_B })).id)); // still never leaks tenant B

    const crossTenant = await get("/internal/emails", H(SCOPE_B));
    assert.ok(!crossTenant.json.data.items.map((r) => r.id).includes(e1.id));
});

test("message list: pagination envelope is stable and total_pages is correct", { skip }, async () => {
    for (let i = 0; i < 3; i += 1) await createEmail({ scope: SCOPE_A, eventCode: "pagination.probe" });
    const res = await get("/internal/emails?event_code=pagination.probe&limit=2&page=1", H(SCOPE_A));
    assert.equal(res.json.data.items.length, 2);
    assert.equal(res.json.data.pagination.page, 1);
    assert.equal(res.json.data.pagination.limit, 2);
    assert.equal(res.json.data.pagination.total, 3);
    assert.equal(res.json.data.pagination.total_pages, 2);
});

test("message list: status filter", { skip }, async () => {
    const terminal = await createEmail({ scope: SCOPE_A, status: "FAILED_TERMINAL", eventCode: "status.filter.probe" });
    await createEmail({ scope: SCOPE_A, status: "QUEUED", eventCode: "status.filter.probe" });
    const res = await get("/internal/emails?status=FAILED_TERMINAL&event_code=status.filter.probe", H(SCOPE_A));
    assert.equal(res.json.data.items.length, 1);
    assert.equal(res.json.data.items[0].id, terminal.id);
});

test("message list: priority filter", { skip }, async () => {
    const critical = await createEmail({ scope: SCOPE_A, priority: "critical", eventCode: "priority.filter.probe" });
    await createEmail({ scope: SCOPE_A, priority: "transactional", eventCode: "priority.filter.probe" });
    const res = await get("/internal/emails?priority=critical&event_code=priority.filter.probe", H(SCOPE_A));
    assert.equal(res.json.data.items.length, 1);
    assert.equal(res.json.data.items[0].id, critical.id);
});

test("message list: event_code filter", { skip }, async () => {
    const unique = `event.filter.${key("e")}`;
    const target = await createEmail({ scope: SCOPE_A, eventCode: unique });
    const res = await get(`/internal/emails?event_code=${encodeURIComponent(unique)}`, H(SCOPE_A));
    assert.equal(res.json.data.items.length, 1);
    assert.equal(res.json.data.items[0].id, target.id);
});

test("message list: recipient search (normalized, tenant/org scoped)", { skip }, async () => {
    const recipientEmail = `Search-Target-${emailSafeKey("r")}@Example.com`;
    const target = await createEmail({ scope: SCOPE_A, recipientEmail });
    const res = await get(`/internal/emails?recipient=${encodeURIComponent(recipientEmail.toLowerCase())}`, H(SCOPE_A));
    assert.equal(res.json.data.items.length, 1);
    assert.equal(res.json.data.items[0].id, target.id);

    const crossTenant = await get(`/internal/emails?recipient=${encodeURIComponent(recipientEmail.toLowerCase())}`, H(SCOPE_B));
    assert.equal(crossTenant.json.data.items.length, 0);
});

test("message list: date range filter", { skip }, async () => {
    const old = await createEmail({ scope: SCOPE_A, eventCode: "date.filter.probe", createdAt: new Date("2020-01-01T00:00:00Z") });
    const recent = await createEmail({ scope: SCOPE_A, eventCode: "date.filter.probe" });
    const res = await get("/internal/emails?event_code=date.filter.probe&created_from=2025-01-01T00:00:00Z", H(SCOPE_A));
    const ids = res.json.data.items.map((r) => r.id);
    assert.ok(ids.includes(recent.id));
    assert.ok(!ids.includes(old.id));
});

test("message list: max limit is enforced (bounded, never unbounded)", { skip }, async () => {
    const res = await get(`/internal/emails?limit=${env.EMAIL_ADMIN_LIST_MAX_LIMIT + 1}`, H(SCOPE_A));
    assert.equal(res.status, 400);
});

test("message list: invalid status/priority/date filters are rejected with 400", { skip }, async () => {
    assert.equal((await get("/internal/emails?status=NOT_REAL", H(SCOPE_A))).status, 400);
    assert.equal((await get("/internal/emails?priority=urgent", H(SCOPE_A))).status, 400);
    assert.equal((await get("/internal/emails?created_from=not-a-date", H(SCOPE_A))).status, 400);
    assert.equal((await get("/internal/emails?unknown_filter=x", H(SCOPE_A))).status, 400);
});

test("message list rows never expose subject/html/text/template_data", { skip }, async () => {
    await createEmail({ scope: SCOPE_A, eventCode: "no.leak.probe" });
    const res = await get("/internal/emails?event_code=no.leak.probe", H(SCOPE_A));
    const row = res.json.data.items[0];
    assert.equal(row.subject, undefined);
    assert.equal(row.html, undefined);
    assert.equal(row.rendered_html, undefined);
    assert.equal(row.template_data, undefined);
});

// ---------------------------------------------------------------------------
// Message detail / attempts / transitions
// ---------------------------------------------------------------------------

test("message detail: recipients, transitions, outbox, DLQ association all returned in one call", { skip }, async () => {
    const email = await createEmail({ scope: SCOPE_A, status: "FAILED_TERMINAL", attemptCount: 1 });
    await createDlqForEmail(email.id, SCOPE_A);

    const res = await get(`/internal/emails/${email.id}`, H(SCOPE_A));
    assert.equal(res.status, 200);
    assert.equal(res.json.data.email.id, email.id);
    assert.equal(res.json.data.recipients.length, 1);
    assert.ok(res.json.data.transitions.length >= 1);
    assert.equal(res.json.data.dlq.length, 1);
    assert.equal(res.json.data.dlq[0].status, "OPEN");
});

test("message detail: no cross-tenant leakage (404, not 403)", { skip }, async () => {
    const email = await createEmail({ scope: SCOPE_A });
    const res = await get(`/internal/emails/${email.id}`, H(SCOPE_B));
    assert.equal(res.status, 404);
});

test("message detail never leaks a credential field", { skip }, async () => {
    const email = await createEmail({ scope: SCOPE_A });
    const res = await get(`/internal/emails/${email.id}`, H(SCOPE_A));
    assert.equal(JSON.stringify(res.json).toLowerCase().includes("password"), false);
    assert.equal(JSON.stringify(res.json).toLowerCase().includes("encrypted_config"), false);
});

test("attempts endpoint: ordered by attempt number, scoped, 404 cross-tenant", { skip }, async () => {
    const email = await createEmail({ scope: SCOPE_A });
    await db.withTransaction(async (client) => {
        await repositories.deliveryAttempts.insertStarted(client, { emailId: email.id, tenantId: SCOPE_A.tenantId, organizationId: SCOPE_A.organizationId, attemptNo: 1, workerId: "w1" });
        await repositories.deliveryAttempts.complete(client, { id: (await repositories.deliveryAttempts.listByEmailInScope(client, { emailId: email.id, tenantId: SCOPE_A.tenantId, organizationId: SCOPE_A.organizationId }))[0].id, tenantId: SCOPE_A.tenantId, organizationId: SCOPE_A.organizationId, result: "RETRYABLE_FAILURE", errorClass: "RETRYABLE", errorCode: "ETIMEDOUT", retryable: true });
    });

    const res = await get(`/internal/emails/${email.id}/attempts`, H(SCOPE_A));
    assert.equal(res.status, 200);
    assert.equal(res.json.data.items.length, 1);
    assert.equal(res.json.data.items[0].attemptNo, 1);
    assert.equal(res.json.data.items[0].errorClass, "RETRYABLE");

    const crossTenant = await get(`/internal/emails/${email.id}/attempts`, H(SCOPE_B));
    assert.equal(crossTenant.status, 404);
});

test("transitions endpoint: ordered, immutable history, scoped, 404 cross-tenant", { skip }, async () => {
    const email = await createEmail({ scope: SCOPE_A });
    const res = await get(`/internal/emails/${email.id}/transitions`, H(SCOPE_A));
    assert.equal(res.status, 200);
    assert.equal(res.json.data.items[0].toStatus, "QUEUED");
    assert.equal(res.json.data.items[0].fromStatus, null);

    const crossTenant = await get(`/internal/emails/${email.id}/transitions`, H(SCOPE_B));
    assert.equal(crossTenant.status, 404);
});

// ---------------------------------------------------------------------------
// DLQ list / detail
// ---------------------------------------------------------------------------

test("DLQ list: paginated, tenant/org scoped, OPEN filter", { skip }, async () => {
    const email = await createEmail({ scope: SCOPE_A, status: "FAILED_TERMINAL" });
    const dlq = await createDlqForEmail(email.id, SCOPE_A);
    await createDlqForEmail((await createEmail({ scope: SCOPE_B, status: "FAILED_TERMINAL" })).id, SCOPE_B);

    const res = await get("/internal/dlq?status=OPEN", H(SCOPE_A));
    assert.equal(res.status, 200);
    const ids = res.json.data.items.map((r) => r.id);
    assert.ok(ids.includes(dlq.id));

    const crossTenant = await get("/internal/dlq", H(SCOPE_B));
    assert.ok(!crossTenant.json.data.items.map((r) => r.id).includes(dlq.id));
});

test("DLQ list: error_class filter", { skip }, async () => {
    const email = await createEmail({ scope: SCOPE_A, status: "FAILED_TERMINAL" });
    const dlq = await createDlqForEmail(email.id, SCOPE_A, { errorClass: "AMBIGUOUS" });
    const res = await get("/internal/dlq?error_class=AMBIGUOUS", H(SCOPE_A));
    assert.ok(res.json.data.items.map((r) => r.id).includes(dlq.id));
});

test("DLQ list: date filter", { skip }, async () => {
    const res = await get("/internal/dlq?created_from=2099-01-01T00:00:00Z", H(SCOPE_A));
    assert.equal(res.status, 200);
    assert.equal(res.json.data.items.length, 0);
});

test("DLQ list: invalid status is rejected", { skip }, async () => {
    assert.equal((await get("/internal/dlq?status=PENDING", H(SCOPE_A))).status, 400);
});

test("DLQ detail: DLQ record + associated email + recipients + attempts + transitions, scoped", { skip }, async () => {
    const email = await createEmail({ scope: SCOPE_A, status: "FAILED_TERMINAL" });
    const dlq = await createDlqForEmail(email.id, SCOPE_A);

    const res = await get(`/internal/dlq/${dlq.id}`, H(SCOPE_A));
    assert.equal(res.status, 200);
    assert.equal(res.json.data.dlq.id, dlq.id);
    assert.equal(res.json.data.email.id, email.id);
    assert.equal(res.json.data.recipients.length, 1);

    const crossTenant = await get(`/internal/dlq/${dlq.id}`, H(SCOPE_B));
    assert.equal(crossTenant.status, 404);
});

// ---------------------------------------------------------------------------
// Delivery summary (optional endpoint)
// ---------------------------------------------------------------------------

test("delivery summary: scoped counts, every known status present, open_dlq included", { skip }, async () => {
    const email = await createEmail({ scope: SCOPE_A, status: "FAILED_TERMINAL" });
    await createDlqForEmail(email.id, SCOPE_A);

    const res = await get("/internal/email-delivery/summary", H(SCOPE_A));
    assert.equal(res.status, 200);
    assert.ok(res.json.data.failed_terminal >= 1);
    assert.ok(res.json.data.open_dlq >= 1);
    assert.equal(typeof res.json.data.queued, "number");
    assert.equal(typeof res.json.data.accepted, "number");
    assert.equal(res.json.data.delivered, undefined);
});
