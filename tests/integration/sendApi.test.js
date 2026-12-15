// Durable send API against Docker PostgreSQL (+ Redis for the "no jobs
// created" checks). INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const migrate = require("../../src/db/migrate");
const { createRepositories } = require("../../src/repositories");
const { createEmailAcceptanceService } = require("../../src/services/emailAcceptance.service");
const { createTemplateService } = require("../../src/services/template.service");
const { createShutdownController } = require("../../src/utils/gracefulShutdown");
const { getRole } = require("../../src/roles");
const { testEnvSource, VALID_TOKEN, NOTIFICATION_TOKEN } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";

const TABLES = ["email_status_transitions", "email_idempotency_keys", "email_outbox", "email_delivery_attempts", "email_recipients", "email_messages"];
const TEMPLATE_TABLES = ["email_template_versions", "email_templates"];
const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });

let env;
let db;
let api;
let shutdown;
let url;

const H = (overrides = {}) => ({
    Authorization: `Bearer ${VALID_TOKEN}`,
    "X-Tenant-Id": "12",
    "X-Organization-Id": "45",
    "Content-Type": "application/json",
    ...overrides,
});
const payload = (overrides = {}) => ({
    event_code: "payment.received",
    template_code: "payment_received",
    recipients: [{ type: "to", email: "customer@example.com" }],
    data: { customer_name: "Rahul", amount: 12500, invoice_number: "INV-1022" },
    priority: "transactional",
    ...overrides,
});
const post = async (path, headers, body) => {
    const res = await fetch(`${url}${path}`, { method: "POST", headers, body: JSON.stringify(body ?? {}) });
    return { status: res.status, headers: res.headers, json: await res.json() };
};
const get = async (path, headers) => {
    const res = await fetch(`${url}${path}`, { headers });
    return { status: res.status, json: await res.json() };
};
const count = async (table, where = "", params = []) => Number((await db.query(`SELECT count(*)::int AS n FROM ${table} ${where}`, params)).rows[0].n);
let keySeq = 0;
const key = (label) => `itest:${label}:${Date.now()}:${(keySeq += 1)}`;

test.before(async () => {
    if (!enabled) return;
    env = loadEnv({
        source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, PORT: "0", REDIS_KEY_PREFIX: "triostack:email:itest", STARTUP_DEPENDENCY_TIMEOUT_MS: "5000", INTERNAL_SERVICE_TOKEN_NOTIFICATION: NOTIFICATION_TOKEN }),
        loadDotenv: false,
    });
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    await db.query(`TRUNCATE ${TEMPLATE_TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    // Phase 7: TEMPLATE-mode acceptance now resolves+validates a real
    // template (spec §43) -- seed a PLATFORM-scoped "payment_received"
    // template (resolves for every tenant/org this file exercises) so this
    // Phase 2 suite's existing payload()/template_code fixture keeps working.
    const templateService = createTemplateService({ env, logger, db, repositories: createRepositories() });
    const platformScope = { tenantId: null, organizationId: null, userId: null, actorType: "SYSTEM" };
    const seeded = await templateService.create({ scope: platformScope, body: { scope_type: "PLATFORM", template_code: "payment_received", name: "Payment received (seed)" } });
    await templateService.updateVersion({
        id: seeded.template.id,
        versionId: seeded.draft_version.id,
        scope: platformScope,
        body: { subject_template: "Payment received", designer_schema: { version: 1, blocks: [{ id: "t", type: "text", props: { text: "Thanks {{customer_name}}" } }] } },
    });
    await templateService.publish({ id: seeded.template.id, scope: platformScope });
    shutdown = createShutdownController({ logger, timeoutMs: 10000, exit: () => {} });
    api = await getRole("email-api").start({ env, logger, shutdown });
    url = `http://127.0.0.1:${api.server.address().port}`;
});
test.after(async () => {
    if (!enabled) return;
    await shutdown.shutdown("test");
    await db.close();
});

test("valid request -> 202 QUEUED, one message, recipients, transition, PENDING outbox, idempotency row; ids are strings", { skip }, async () => {
    const k = key("accept");
    const res = await post("/internal/emails", H({ "Idempotency-Key": k, "X-User-Id": "101", "X-Software-Id": "7", "X-Request-Id": "req-accept-1" }), payload({ recipients: [{ type: "to", email: "Customer@Example.com", name: "Rahul" }, { type: "cc", email: "ops@example.com" }] }));
    assert.equal(res.status, 202);
    assert.equal(res.json.success, true);
    assert.equal(res.json.data.status, "QUEUED");
    assert.equal(typeof res.json.data.email_id, "string");
    const id = res.json.data.email_id;

    const message = (await db.query("SELECT * FROM email_messages WHERE id = $1", [id])).rows[0];
    assert.equal(message.tenant_id, "12");
    assert.equal(message.organization_id, "45");
    assert.equal(message.user_id, "101");
    assert.equal(message.software_id, "7");
    assert.equal(message.actor_type, "USER");
    assert.equal(message.caller, "bff");
    assert.equal(message.content_mode, "TEMPLATE");
    assert.equal(message.template_code, "payment_received");
    assert.equal(message.subject, null); // nothing rendered in Phase 2
    assert.equal(message.rendered_html, null);
    assert.deepEqual(message.template_data, { customer_name: "Rahul", amount: 12500, invoice_number: "INV-1022" });
    assert.equal(message.queue_name, "email-transactional");
    assert.equal(message.idempotency_key, k);
    assert.equal(message.request_id, "req-accept-1");
    assert.equal(message.status, "QUEUED");

    const recipients = (await db.query("SELECT * FROM email_recipients WHERE email_id = $1 ORDER BY id", [id])).rows;
    assert.equal(recipients.length, 2);
    assert.deepEqual(recipients.map((r) => [r.recipient_type, r.normalized_email, r.email_address, r.display_name, r.status]), [
        ["TO", "customer@example.com", "Customer@Example.com", "Rahul", "PENDING"],
        ["CC", "ops@example.com", "ops@example.com", null, "PENDING"],
    ]);

    const transitions = (await db.query("SELECT * FROM email_status_transitions WHERE email_id = $1", [id])).rows;
    assert.equal(transitions.length, 1);
    assert.equal(transitions[0].from_status, null);
    assert.equal(transitions[0].to_status, "QUEUED");
    assert.equal(transitions[0].user_id, "101");
    assert.equal(transitions[0].request_id, "req-accept-1");

    const outbox = (await db.query("SELECT * FROM email_outbox WHERE email_id = $1", [id])).rows;
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].status, "PENDING");
    assert.equal(outbox[0].queue_name, "email-transactional");
    assert.equal(outbox[0].job_id, `email-${id}`);
    assert.deepEqual(outbox[0].payload, { email_id: id, tenant_id: "12", organization_id: "45" });

    const idem = (await db.query("SELECT * FROM email_idempotency_keys WHERE idempotency_key = $1", [k])).rows;
    assert.equal(idem.length, 1);
    assert.equal(idem[0].email_id, id);
    assert.equal(idem[0].tenant_id, "12");
    assert.match(idem[0].request_hash, /^[0-9a-f]{64}$/);

    // No BullMQ job was created.
    for (const queue of api.queues.all()) assert.equal((await queue.getJobCounts("waiting", "delayed")).waiting, 0);
    assert.equal((await api.queues.get("email-transactional").getJob(`email-${id}`)) ?? null, null);
});

test("critical priority routes to email-critical; raw content stored as-is for an allowed caller", { skip }, async () => {
    const res = await post("/internal/emails", H({ "Idempotency-Key": key("raw") }), { recipients: [{ type: "to", email: "a@example.com" }], subject: "Your code", text: "123456", priority: "critical" });
    assert.equal(res.status, 202);
    const row = (await db.query("SELECT queue_name, content_mode, subject, rendered_text, template_code FROM email_messages WHERE id = $1", [res.json.data.email_id])).rows[0];
    assert.deepEqual(row, { queue_name: "email-critical", content_mode: "RAW", subject: "Your code", rendered_text: "123456", template_code: null });
    assert.equal((await db.query("SELECT queue_name FROM email_outbox WHERE email_id = $1", [res.json.data.email_id])).rows[0].queue_name, "email-critical");
});

test("nullable user: X-User-Id absent -> user_id NULL, actor SERVICE, no fake user anywhere", { skip }, async () => {
    const res = await post("/internal/emails", H({ "Idempotency-Key": key("nouser") }), payload());
    assert.equal(res.status, 202);
    const id = res.json.data.email_id;
    const row = (await db.query("SELECT user_id, actor_type FROM email_messages WHERE id = $1", [id])).rows[0];
    assert.equal(row.user_id, null);
    assert.equal(row.actor_type, "SERVICE");
    assert.equal((await db.query("SELECT user_id FROM email_status_transitions WHERE email_id = $1", [id])).rows[0].user_id, null);
    const explicit = await post("/internal/emails", H({ "Idempotency-Key": key("actor"), "X-Actor-Type": "scheduled_job" }), payload());
    assert.equal((await db.query("SELECT user_id, actor_type FROM email_messages WHERE id = $1", [explicit.json.data.email_id])).rows[0].actor_type, "SCHEDULED_JOB");
    assert.equal(await count("email_messages", "WHERE user_id = 0"), 0);
});

test("GET is scoped: owner sees the durable view, another tenant/org gets 404", { skip }, async () => {
    const created = await post("/internal/emails", H({ "Idempotency-Key": key("get") }), payload({ recipients: [{ type: "to", email: "x@example.com" }, { type: "bcc", email: "y@example.com" }] }));
    const id = created.json.data.email_id;

    const own = await get(`/internal/emails/${id}`, H());
    assert.equal(own.status, 200);
    assert.equal(own.json.data.email.id, id);
    assert.equal(own.json.data.email.status, "QUEUED");
    assert.equal(own.json.data.email.priority, "transactional");
    assert.equal(own.json.data.email.eventCode, "payment.received");
    assert.equal(own.json.data.email.templateCode, "payment_received");
    assert.equal(own.json.data.email.cancelledAt, null);
    assert.equal(own.json.data.recipients.length, 2);
    assert.equal(own.json.data.transitions.length, 1);
    assert.equal(own.json.data.outbox[0].status, "PENDING");
    assert.equal(own.json.data.email.templateData, undefined); // body/data never exposed here

    const otherTenant = await get(`/internal/emails/${id}`, H({ "X-Tenant-Id": "13" }));
    assert.equal(otherTenant.status, 404);
    assert.equal(otherTenant.json.error.code, "NOT_FOUND");
    const otherOrg = await get(`/internal/emails/${id}`, H({ "X-Organization-Id": "46" }));
    assert.equal(otherOrg.status, 404);
    const missing = await get(`/internal/emails/999999999`, H());
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.message, otherTenant.json.error.message);
});

test("delivery-feedback sync: a caller holding only the notification-service token can send AND read its own email's status via GET /:id, scoped exactly like the bff caller", { skip }, async () => {
    const NOTIFICATION_HEADERS = { Authorization: `Bearer ${NOTIFICATION_TOKEN}`, "X-Tenant-Id": "12", "X-Organization-Id": "45", "Content-Type": "application/json" };
    const created = await post("/internal/emails", { ...NOTIFICATION_HEADERS, "Idempotency-Key": key("notif-sync") }, payload());
    assert.equal(created.status, 202);
    const id = created.json.data.email_id;

    const own = await get(`/internal/emails/${id}`, NOTIFICATION_HEADERS);
    assert.equal(own.status, 200);
    assert.equal(own.json.data.email.id, id);
    assert.equal(own.json.data.email.status, "QUEUED");

    // Same scope isolation the bff caller gets - a notification-service token cannot read
    // another tenant's email either.
    const wrongTenant = await get(`/internal/emails/${id}`, { ...NOTIFICATION_HEADERS, "X-Tenant-Id": "13" });
    assert.equal(wrongTenant.status, 404);

    // Still cannot list, get attempts/transitions, or cancel - only POST / and GET /:id are granted.
    const list = await get("/internal/emails", NOTIFICATION_HEADERS);
    assert.equal(list.status, 403);
    const attempts = await get(`/internal/emails/${id}/attempts`, NOTIFICATION_HEADERS);
    assert.equal(attempts.status, 403);
    const cancel = await post(`/internal/emails/${id}/cancel`, NOTIFICATION_HEADERS, {});
    assert.equal(cancel.status, 403);
});

test("idempotency: replay returns the same email (200 + Idempotent-Replay), no duplicate rows", { skip }, async () => {
    const k = key("replay");
    const first = await post("/internal/emails", H({ "Idempotency-Key": k }), payload());
    assert.equal(first.status, 202);
    const id = first.json.data.email_id;

    // Same logical request, different key order / whitespace / recipient case / request id.
    const reordered = { priority: "transactional", data: { invoice_number: "INV-1022", amount: 12500, customer_name: "Rahul" }, recipients: [{ email: "CUSTOMER@example.com", type: "TO" }], template_code: "payment_received", event_code: "payment.received" };
    const second = await post("/internal/emails", H({ "Idempotency-Key": k, "X-Request-Id": "another-request" }), reordered);
    assert.equal(second.status, 200);
    assert.equal(second.headers.get("idempotent-replay"), "true");
    assert.equal(second.json.data.email_id, id);
    assert.equal(second.json.data.status, "QUEUED");

    assert.equal(await count("email_messages", "WHERE idempotency_key = $1", [k]), 1);
    assert.equal(await count("email_recipients", "WHERE email_id = $1", [id]), 1);
    assert.equal(await count("email_outbox", "WHERE email_id = $1", [id]), 1);
    assert.equal(await count("email_status_transitions", "WHERE email_id = $1", [id]), 1);
    assert.equal(await count("email_idempotency_keys", "WHERE idempotency_key = $1", [k]), 1);
});

test("idempotency: same key with a different payload -> 409 IDEMPOTENCY_CONFLICT, nothing new persisted", { skip }, async () => {
    const k = key("conflict");
    const first = await post("/internal/emails", H({ "Idempotency-Key": k }), payload());
    assert.equal(first.status, 202);
    const before = await count("email_messages");
    const res = await post("/internal/emails", H({ "Idempotency-Key": k }), payload({ data: { customer_name: "Rahul", amount: 99, invoice_number: "INV-1022" } }));
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(await count("email_messages"), before);
    const otherRecipients = await post("/internal/emails", H({ "Idempotency-Key": k }), payload({ recipients: [{ type: "to", email: "someone-else@example.com" }] }));
    assert.equal(otherRecipients.status, 409);
});

test("idempotency: the same key is independent per tenant and per organization", { skip }, async () => {
    const k = key("scoped");
    const a = await post("/internal/emails", H({ "Idempotency-Key": k }), payload());
    const b = await post("/internal/emails", H({ "Idempotency-Key": k, "X-Tenant-Id": "13" }), payload());
    const c = await post("/internal/emails", H({ "Idempotency-Key": k, "X-Organization-Id": "46" }), payload());
    assert.equal(a.status, 202);
    assert.equal(b.status, 202);
    assert.equal(c.status, 202);
    const ids = new Set([a.json.data.email_id, b.json.data.email_id, c.json.data.email_id]);
    assert.equal(ids.size, 3);
    assert.equal(await count("email_idempotency_keys", "WHERE idempotency_key = $1", [k]), 3);
});

test("idempotency under concurrency: 12 identical simultaneous requests -> one logical email", { skip }, async () => {
    const k = key("concurrent");
    const results = await Promise.all(Array.from({ length: 12 }, () => post("/internal/emails", H({ "Idempotency-Key": k }), payload())));
    const statuses = results.map((r) => r.status).sort();
    assert.ok(results.every((r) => r.json.success === true), JSON.stringify(statuses));
    assert.equal(statuses.filter((s) => s === 202).length, 1);
    assert.equal(statuses.filter((s) => s === 200).length, 11);
    const ids = new Set(results.map((r) => r.json.data.email_id));
    assert.equal(ids.size, 1);
    const [id] = ids;
    assert.equal(await count("email_messages", "WHERE idempotency_key = $1", [k]), 1);
    assert.equal(await count("email_recipients", "WHERE email_id = $1", [id]), 1);
    assert.equal(await count("email_outbox", "WHERE email_id = $1", [id]), 1);
    assert.equal(await count("email_status_transitions", "WHERE email_id = $1", [id]), 1);
    assert.equal(await count("email_idempotency_keys", "WHERE idempotency_key = $1", [k]), 1);
});

// ---------------------------------------------------------------------------
// Phase 13 hardening: idempotency TTL is expiry-AWARE, not just cleaned up
// later (review finding: "idempotency TTL never enforced/cleaned"). An
// EXPIRED reservation must never be replayed against or 409'd against --
// it must be silently replaced with a brand-new reservation/email, exactly
// as if the Idempotency-Key had never been used before. These tests force
// expiry directly via SQL (EMAIL_IDEMPOTENCY_TTL_DAYS has a 1-day minimum,
// too coarse to wait out in a test) rather than waiting out any real clock.
// ---------------------------------------------------------------------------
const expire = async (idempotencyKey) => db.query("UPDATE email_idempotency_keys SET expires_at = now() - interval '1 hour' WHERE idempotency_key = $1", [idempotencyKey]);

test("idempotency: an EXPIRED key with the SAME payload -> a brand-new email (202), not a replay", { skip }, async () => {
    const k = key("expired-same");
    const first = await post("/internal/emails", H({ "Idempotency-Key": k }), payload());
    assert.equal(first.status, 202);
    const firstId = first.json.data.email_id;

    await expire(k);

    const second = await post("/internal/emails", H({ "Idempotency-Key": k }), payload());
    assert.equal(second.status, 202);
    assert.equal(second.headers.get("idempotent-replay"), null);
    const secondId = second.json.data.email_id;
    assert.notEqual(secondId, firstId);

    // Old email row remains historical -- it is NOT deleted.
    assert.equal(await count("email_messages", "WHERE id = $1", [firstId]), 1);
    assert.equal(await count("email_messages", "WHERE id = $1", [secondId]), 1);
    // Exactly one reservation for this key now exists -- the expired one was
    // replaced, not kept alongside the new one.
    const rows = (await db.query("SELECT email_id FROM email_idempotency_keys WHERE idempotency_key = $1", [k])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].email_id, secondId);
});

test("idempotency: an EXPIRED key with a DIFFERENT payload -> a brand-new email (202), not 409", { skip }, async () => {
    const k = key("expired-diff");
    const first = await post("/internal/emails", H({ "Idempotency-Key": k }), payload());
    assert.equal(first.status, 202);
    const firstId = first.json.data.email_id;

    await expire(k);

    const second = await post("/internal/emails", H({ "Idempotency-Key": k }), payload({ data: { customer_name: "Someone Else", amount: 1, invoice_number: "INV-9999" } }));
    assert.equal(second.status, 202);
    const secondId = second.json.data.email_id;
    assert.notEqual(secondId, firstId);
    assert.equal(await count("email_idempotency_keys", "WHERE idempotency_key = $1", [k]), 1);
});

test("idempotency: N requests racing right after expiry -> exactly one new logical email, old email untouched", { skip }, async () => {
    const k = key("expired-race");
    const first = await post("/internal/emails", H({ "Idempotency-Key": k }), payload());
    assert.equal(first.status, 202);
    const firstId = first.json.data.email_id;

    await expire(k);

    const results = await Promise.all(Array.from({ length: 12 }, () => post("/internal/emails", H({ "Idempotency-Key": k }), payload())));
    const statuses = results.map((r) => r.status).sort();
    assert.equal(statuses.filter((s) => s === 202).length, 1, JSON.stringify(statuses));
    assert.equal(statuses.filter((s) => s === 200).length, 11);

    const newIds = new Set(results.map((r) => r.json.data.email_id));
    assert.equal(newIds.size, 1);
    const [newId] = newIds;
    assert.notEqual(newId, firstId);

    assert.equal(await count("email_messages", "WHERE id = $1", [firstId]), 1);
    assert.equal(await count("email_messages", "WHERE idempotency_key = $1", [k]), 2); // old (historical) + new
    assert.equal(await count("email_idempotency_keys", "WHERE idempotency_key = $1", [k]), 1);
    assert.equal((await db.query("SELECT email_id FROM email_idempotency_keys WHERE idempotency_key = $1", [k])).rows[0].email_id, newId);
    assert.equal(await count("email_recipients", "WHERE email_id = $1", [newId]), 1);
    assert.equal(await count("email_outbox", "WHERE email_id = $1", [newId]), 1);
});

test("rollback: a failure at any step of the acceptance transaction leaves no partial rows", { skip }, async () => {
    const scope = { tenantId: "12", organizationId: "45", userId: null, softwareId: null, actorType: "SERVICE", authType: null, caller: "bff", idempotencyKey: null, requestId: "rb" };
    const { buildSendEmailSchema } = require("../../src/validators/emailRequest");
    const body = buildSendEmailSchema(env).parse(payload());
    const real = createRepositories();
    const failing = (fn) => async () => {
        throw new Error(`injected ${fn} failure`);
    };
    const cases = [
        ["recipients", { recipients: { ...real.recipients, insertMany: failing("recipient") } }],
        ["outbox", { outbox: { ...real.outbox, insertPending: failing("outbox") } }],
        ["transition", { statusTransitions: { ...real.statusTransitions, append: failing("transition") } }],
        ["attach", { idempotency: { ...real.idempotency, attachEmail: failing("attach") } }],
    ];
    for (const [label, overrides] of cases) {
        const k = key(`rollback-${label}`);
        const service = createEmailAcceptanceService({ env, logger, db, repositories: createRepositories(overrides) });
        const before = { messages: await count("email_messages"), recipients: await count("email_recipients"), outbox: await count("email_outbox"), transitions: await count("email_status_transitions") };
        await assert.rejects(service.accept({ scope: { ...scope, idempotencyKey: k }, body, requestId: "rb" }), new RegExp(`injected ${label === "transition" ? "transition" : label === "attach" ? "attach" : label === "outbox" ? "outbox" : "recipient"} failure`));
        assert.equal(await count("email_messages"), before.messages, `${label}: messages`);
        assert.equal(await count("email_recipients"), before.recipients, `${label}: recipients`);
        assert.equal(await count("email_outbox"), before.outbox, `${label}: outbox`);
        assert.equal(await count("email_status_transitions"), before.transitions, `${label}: transitions`);
        assert.equal(await count("email_idempotency_keys", "WHERE idempotency_key = $1", [k]), 0, `${label}: idempotency`);
        assert.equal(await count("email_messages", "WHERE idempotency_key = $1", [k]), 0);
    }
    // Referential integrity is also enforced by the schema itself -- Phase
    // 15's email_child_scope_matches_parent() trigger (migration 013) now
    // rejects this BEFORE the plain FK constraint even runs (a BEFORE ROW
    // trigger fires ahead of FK enforcement), with its own message, but the
    // safety property is identical: an orphaned outbox row naming a
    // nonexistent email_id is never accepted either way.
    await assert.rejects(db.query("INSERT INTO email_outbox (email_id, tenant_id, organization_id, queue_name, job_name, job_id) VALUES (999999, 1, 1, 'q', 'j', 'orphan')"), /foreign key|does not reference an existing email_messages row/);
});

test("Redis outage: acceptance still commits and returns 202, and /ready reports 200/degraded (redis/queues are non-blocking for email-api -- Phase 13 fix)", { skip }, async () => {
    const deadEnv = loadEnv({
        source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: "redis://127.0.0.1:1", PORT: "0", STARTUP_DEPENDENCY_TIMEOUT_MS: "500", READINESS_CHECK_TIMEOUT_MS: "300" }),
        loadDotenv: false,
    });
    const deadShutdown = createShutdownController({ logger, timeoutMs: 10000, exit: () => {} });
    const deadApi = await getRole("email-api").start({ env: deadEnv, logger, shutdown: deadShutdown });
    const deadUrl = `http://127.0.0.1:${deadApi.server.address().port}`;
    try {
        // Phase 13 fix: this used to be 503 -- contradicting the service's
        // own documented architecture (acceptance never depends on Redis).
        // A required-check failure was pulling email-api out of rotation for
        // exactly the outage it's designed to survive. Redis/queues are now
        // non-blocking readiness checks for this role: /ready reports 200
        // with the degraded dependency still visible in `checks`, so an
        // operator/load-balancer can see it without losing traffic.
        const ready = await fetch(`${deadUrl}/ready`);
        assert.equal(ready.status, 200);
        assert.deepEqual((await ready.json()).data.checks, { database: true, redis: false, queues: false, migrations: true });

        const k = key("redis-down");
        const res = await fetch(`${deadUrl}/internal/emails`, { method: "POST", headers: H({ "Idempotency-Key": k }), body: JSON.stringify(payload()) });
        assert.equal(res.status, 202);
        const id = (await res.json()).data.email_id;
        assert.equal((await db.query("SELECT status FROM email_messages WHERE id = $1", [id])).rows[0].status, "QUEUED");
        assert.equal(await count("email_recipients", "WHERE email_id = $1", [id]), 1);
        assert.equal((await db.query("SELECT status FROM email_outbox WHERE email_id = $1", [id])).rows[0].status, "PENDING");
    } finally {
        await deadShutdown.shutdown("test");
    }
    // Nothing publishes on its own: the row is still PENDING and no queue has a job.
    assert.ok((await count("email_outbox", "WHERE status = 'PENDING'")) > 0);
    for (const queue of api.queues.all()) assert.equal((await queue.getJobCounts("waiting", "delayed")).waiting, 0);
});

test("cancellation: QUEUED -> CANCELLED, transition appended, outbox voided (kept), recipients cancelled, idempotent, scoped", { skip }, async () => {
    const created = await post("/internal/emails", H({ "Idempotency-Key": key("cancel") }), payload());
    const id = created.json.data.email_id;

    const wrongTenant = await post(`/internal/emails/${id}/cancel`, H({ "X-Tenant-Id": "13" }), {});
    assert.equal(wrongTenant.status, 404);
    assert.equal((await db.query("SELECT status FROM email_messages WHERE id = $1", [id])).rows[0].status, "QUEUED");

    const res = await post(`/internal/emails/${id}/cancel`, H({ "X-User-Id": "77", "X-Request-Id": "cancel-1" }), { reason: "customer_request" });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.data, { email_id: id, status: "CANCELLED", already_cancelled: false });

    const message = (await db.query("SELECT status, cancelled_at FROM email_messages WHERE id = $1", [id])).rows[0];
    assert.equal(message.status, "CANCELLED");
    assert.ok(message.cancelled_at);
    const outbox = (await db.query("SELECT status, cancelled_at FROM email_outbox WHERE email_id = $1", [id])).rows;
    assert.equal(outbox.length, 1); // row preserved, not deleted
    assert.equal(outbox[0].status, "CANCELLED");
    assert.ok(outbox[0].cancelled_at);
    assert.equal((await db.query("SELECT status FROM email_recipients WHERE email_id = $1", [id])).rows[0].status, "CANCELLED");
    const transitions = (await db.query("SELECT from_status, to_status, reason, user_id, request_id FROM email_status_transitions WHERE email_id = $1 ORDER BY id", [id])).rows;
    assert.deepEqual(transitions, [
        { from_status: null, to_status: "QUEUED", reason: "accepted", user_id: null, request_id: transitions[0].request_id },
        { from_status: "QUEUED", to_status: "CANCELLED", reason: "customer_request", user_id: "77", request_id: "cancel-1" },
    ]);

    // Publisher contract: a cancelled outbox row is invisible to the PENDING claim and cannot be flipped to PUBLISHED.
    const claim = await db.query("SELECT id FROM email_outbox WHERE status = 'PENDING' AND available_at <= now() AND email_id = $1 FOR UPDATE SKIP LOCKED", [id]);
    assert.equal(claim.rowCount, 0);
    const publish = await db.query("UPDATE email_outbox SET status = 'PUBLISHED', published_at = now() WHERE email_id = $1 AND status = 'PENDING'", [id]);
    assert.equal(publish.rowCount, 0);

    const again = await post(`/internal/emails/${id}/cancel`, H(), {});
    assert.equal(again.status, 200);
    assert.equal(again.json.data.already_cancelled, true);
    assert.equal(await count("email_status_transitions", "WHERE email_id = $1", [id]), 2);

    const view = await get(`/internal/emails/${id}`, H());
    assert.equal(view.json.data.email.status, "CANCELLED");
    assert.ok(view.json.data.email.cancelledAt);
    assert.equal(view.json.data.outbox[0].status, "CANCELLED");
});

test("cancellation is refused once the message is past the pre-submission states", { skip }, async () => {
    const created = await post("/internal/emails", H({ "Idempotency-Key": key("submitted") }), payload());
    const id = created.json.data.email_id;
    await db.query("UPDATE email_messages SET status = 'ACCEPTED', provider_submitted_at = now() WHERE id = $1", [id]);
    const res = await post(`/internal/emails/${id}/cancel`, H(), {});
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, "CONFLICT");
    assert.equal((await db.query("SELECT status FROM email_outbox WHERE email_id = $1", [id])).rows[0].status, "PENDING");
});

test("migrations 002-016: status, down fifteen times (bulk-email tables, then resend catalog seed, then encryption-key-rotation columns, then platform-scope hardening triggers/constraints, then platform-scope columns, then attachments table, then provider-throttle columns, then idempotency-reuse index, then default-uniqueness indexes, then webhooks/suppressions, then templates, then delivery-admin index, then provider configs, then DLQ, then core tables drop, 001 kept), up again", { skip }, async () => {
    const client = new Client({ connectionString: env.DATABASE_URL });
    await client.connect();
    try {
        // Phase 13's expiry-aware idempotency reuse (earlier tests in this
        // file) deliberately creates two email_messages rows sharing the
        // SAME (tenant_id, organization_id, idempotency_key) -- exactly the
        // shape migration 009's UNIQUE-index down-migration cannot coexist
        // with (same caveat migration 008's down-migration doc comment
        // already calls out for pre-existing duplicate defaults). This is
        // the last test in the file and only exercises migration mechanics,
        // never real business data, so it is safe to clear first. Also
        // clears any leftover email_provider_configs referencing the 007
        // seed's 'test' catalog row (left behind by webhookDelivery.test.js
        // fixtures across earlier runs) -- otherwise 007's own down script
        // (`DELETE FROM email_provider_catalog WHERE provider_code = 'test'`)
        // fails on the still-referencing foreign key.
        // Workstream 5: bulk tables can hold FK references (ON DELETE
        // RESTRICT) into email_messages/email_provider_configs -- truncated
        // first, same reasoning as the existing lines below for
        // email_provider_configs' own leftover-fixture problem.
        await client.query("TRUNCATE email_bulk_recipients, email_bulk_chunks, email_bulk_jobs RESTART IDENTITY CASCADE");
        await client.query("TRUNCATE email_status_transitions, email_idempotency_keys, email_outbox, email_delivery_attempts, email_recipients, email_messages RESTART IDENTITY CASCADE");
        await client.query("TRUNCATE email_sender_identities, email_provider_configs RESTART IDENTITY CASCADE");

        const report = await migrate.status(client);
        assert.deepEqual(report.applied.map((m) => m.name), [
            "001_service_foundation.sql",
            "002_core_messages.sql",
            "003_dlq.sql",
            "004_provider_configs.sql",
            "005_delivery_admin.sql",
            "006_templates.sql",
            "007_webhooks_suppressions.sql",
            "008_default_uniqueness.sql",
            "009_idempotency_reuse.sql",
            "010_provider_throttle.sql",
            "011_attachments.sql",
            "012_platform_scope.sql",
            "013_platform_scope_hardening.sql",
            "014_encryption_key_rotation.sql",
            "015_resend_provider.sql",
            "016_bulk_email.sql",
        ]);
        assert.deepEqual(report.pending, []);

        // 016 (email_bulk_jobs/recipients/chunks) is the latest applied
        // migration and comes down first.
        const downBulkEmail = await migrate.down(client, { log: () => {} });
        assert.equal(downBulkEmail.reverted, "016_bulk_email.sql");
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_bulk_jobs'")).rowCount, 0);

        // 015 (resend catalog seed + capability-key rename) comes down next.
        const downResendProvider = await migrate.down(client, { log: () => {} });
        assert.equal(downResendProvider.reverted, "015_resend_provider.sql");
        assert.equal((await client.query("SELECT 1 FROM email_provider_catalog WHERE provider_code = 'resend'")).rowCount, 0);

        // 014 (encryption_key_id / webhook_secret_key_id columns) comes down next.
        const downKeyRotation = await migrate.down(client, { log: () => {} });
        assert.equal(downKeyRotation.reverted, "014_encryption_key_rotation.sql");
        assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'email_provider_configs' AND column_name = 'encryption_key_id'")).rowCount, 0);

        // 013 (positive-id CHECKs, scope_type-explicit default indexes, and
        // the child-scope-matches-parent triggers) comes down next.
        const downHardening = await migrate.down(client, { log: () => {} });
        assert.equal(downHardening.reverted, "013_platform_scope_hardening.sql");
        assert.equal((await client.query("SELECT 1 FROM information_schema.triggers WHERE event_object_table = 'email_outbox' AND trigger_name = 'trg_email_outbox_scope_matches_parent'")).rowCount, 0);

        // 012 (platform/system email scope_type + nullable tenant/org columns)
        // comes down next.
        const downPlatformScope = await migrate.down(client, { log: () => {} });
        assert.equal(downPlatformScope.reverted, "012_platform_scope.sql");
        assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'email_messages' AND column_name = 'scope_type'")).rowCount, 0);
        assert.equal((await client.query("SELECT is_nullable FROM information_schema.columns WHERE table_name = 'email_messages' AND column_name = 'tenant_id'")).rows[0].is_nullable, "NO");

        // 011 (email_attachments) comes down next.
        const downAttachments = await migrate.down(client, { log: () => {} });
        assert.equal(downAttachments.reverted, "011_attachments.sql");
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_attachments'")).rowCount, 0);

        // 010 (adds max_concurrency/max_per_minute to email_provider_configs) comes down next.
        const downProviderThrottle = await migrate.down(client, { log: () => {} });
        assert.equal(downProviderThrottle.reverted, "010_provider_throttle.sql");
        assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'email_provider_configs' AND column_name = 'max_concurrency'")).rowCount, 0);

        // 009 (relaxes email_messages' scope+idempotency_key index from
        // UNIQUE to ordinary, so an expired idempotency reservation's key
        // can be legitimately reused) comes down next.
        const downIdempotencyReuse = await migrate.down(client, { log: () => {} });
        assert.equal(downIdempotencyReuse.reverted, "009_idempotency_reuse.sql");
        assert.equal((await client.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_email_messages_scope_idempotency'")).rows[0].indexdef.includes("UNIQUE"), true);

        // 008 (converts the two "at most one default per scope" indexes from
        // ordinary to UNIQUE) comes down next.
        const downUniqueness = await migrate.down(client, { log: () => {} });
        assert.equal(downUniqueness.reverted, "008_default_uniqueness.sql");
        assert.equal((await client.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'ix_email_provider_configs_scope_default'")).rows[0].indexdef.includes("UNIQUE"), false);

        // 007 (webhook events + suppressions tables, plus new columns on
        // email_provider_configs/email_recipients) is the latest applied
        // migration and comes down first.
        const downWebhooks = await migrate.down(client, { log: () => {} });
        assert.equal(downWebhooks.reverted, "007_webhooks_suppressions.sql");
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_webhook_events'")).rowCount, 0);
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_suppressions'")).rowCount, 0);
        assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'email_recipients' AND column_name = 'last_webhook_event_at'")).rowCount, 0);
        assert.equal((await client.query("SELECT tablename FROM pg_tables WHERE tablename LIKE 'email_%'")).rowCount, 13);

        // 006 (templates/layouts + template_id/template_version_id FKs and
        // the immutability trigger) comes down next -- and its own down
        // ALTERs email_messages, so it must come down before 002 ever
        // touches that table.
        const downTemplates = await migrate.down(client, { log: () => {} });
        assert.equal(downTemplates.reverted, "006_templates.sql");
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_templates'")).rowCount, 0);
        assert.equal((await client.query("SELECT tablename FROM pg_tables WHERE tablename LIKE 'email_%'")).rowCount, 10);

        // 005 (delivery-admin: one index only, no new table) comes down next.
        const downDeliveryAdmin = await migrate.down(client, { log: () => {} });
        assert.equal(downDeliveryAdmin.reverted, "005_delivery_admin.sql");
        assert.equal((await client.query("SELECT 1 FROM pg_indexes WHERE indexname = 'ix_email_messages_scope_status_created'")).rowCount, 0);
        assert.equal((await client.query("SELECT tablename FROM pg_tables WHERE tablename LIKE 'email_%'")).rowCount, 10);

        // 004 (provider configs/senders + the submission_started_at column
        // and FKs on email_messages/email_delivery_attempts) comes down next.
        const downProviders = await migrate.down(client, { log: () => {} });
        assert.equal(downProviders.reverted, "004_provider_configs.sql");
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_provider_configs'")).rowCount, 0);
        assert.equal((await client.query("SELECT tablename FROM pg_tables WHERE tablename LIKE 'email_%'")).rowCount, 7);

        // 003 depends on 002's tables (email_dlq_entries -> email_messages), so
        // it must come down before 002 -- reverting 002 while 003 is still
        // applied would fail on the foreign key, which is itself a useful
        // property (a migration's own down script cannot silently orphan a
        // later one).
        const downDlq = await migrate.down(client, { log: () => {} });
        assert.equal(downDlq.reverted, "003_dlq.sql");
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_dlq_entries'")).rowCount, 0);
        assert.equal((await client.query("SELECT tablename FROM pg_tables WHERE tablename LIKE 'email_%'")).rowCount, 6);

        const downCore = await migrate.down(client, { log: () => {} });
        assert.equal(downCore.reverted, "002_core_messages.sql");
        assert.equal((await client.query("SELECT tablename FROM pg_tables WHERE tablename LIKE 'email_%'")).rowCount, 0);
        assert.equal((await client.query("SELECT 1 FROM pg_proc WHERE proname = 'email_set_updated_at'")).rowCount, 1);

        const upCore = await migrate.up(client, { log: () => {} });
        assert.deepEqual(upCore.applied, ["002_core_messages.sql", "003_dlq.sql", "004_provider_configs.sql", "005_delivery_admin.sql", "006_templates.sql", "007_webhooks_suppressions.sql", "008_default_uniqueness.sql", "009_idempotency_reuse.sql", "010_provider_throttle.sql", "011_attachments.sql", "012_platform_scope.sql", "013_platform_scope_hardening.sql", "014_encryption_key_rotation.sql", "015_resend_provider.sql", "016_bulk_email.sql"]);
        assert.equal((await client.query("SELECT tablename FROM pg_tables WHERE tablename LIKE 'email_%'")).rowCount, 19);
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_attachments'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'email_messages' AND column_name = 'scope_type'")).rowCount, 1);
        assert.equal((await client.query("SELECT is_nullable FROM information_schema.columns WHERE table_name = 'email_messages' AND column_name = 'tenant_id'")).rows[0].is_nullable, "YES");
        assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'email_provider_configs' AND column_name = 'scope_type'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'email_sender_identities' AND column_name = 'scope_type'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM pg_indexes WHERE indexname = 'ix_email_messages_scope_status_created'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_templates'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_webhook_events'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_suppressions'")).rowCount, 1);
        assert.equal((await client.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_email_provider_configs_scope_default'")).rows[0].indexdef.includes("UNIQUE"), true);
        assert.equal((await client.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_email_sender_identities_scope_default'")).rows[0].indexdef.includes("UNIQUE"), true);
        assert.equal((await client.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'ix_email_messages_scope_idempotency'")).rows[0].indexdef.includes("UNIQUE"), false);
        assert.equal((await client.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_email_provider_configs_scope_default'")).rows[0].indexdef.includes("scope_type"), true);
        assert.equal((await client.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_email_sender_identities_scope_default'")).rows[0].indexdef.includes("scope_type"), true);
        // pg_trigger (unlike information_schema.triggers, which reports one
        // row PER EVENT for a multi-event trigger) has exactly one row per
        // trigger object regardless of how many events it covers.
        assert.equal((await client.query("SELECT 1 FROM pg_trigger WHERE tgname = 'trg_email_outbox_scope_matches_parent'")).rowCount, 1);
        assert.ok((await client.query("SELECT 1 FROM pg_constraint WHERE conname = 'ck_email_messages_tenant_id_positive'")).rowCount >= 1);
        assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'email_provider_configs' AND column_name = 'max_concurrency'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'email_provider_configs' AND column_name = 'max_per_minute'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'email_provider_configs' AND column_name = 'encryption_key_id'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'email_provider_configs' AND column_name = 'webhook_secret_key_id'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM email_provider_catalog WHERE provider_code = 'resend'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_bulk_jobs'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_bulk_recipients'")).rowCount, 1);
        assert.equal((await client.query("SELECT 1 FROM pg_tables WHERE tablename = 'email_bulk_chunks'")).rowCount, 1);
    } finally {
        await client.end();
    }
});
