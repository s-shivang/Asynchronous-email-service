// Phase 10 end-to-end: real email-api role (public /webhooks ingress +
// /internal admin routes) + real PostgreSQL + the webhook-processor service
// invoked directly (tick(), same pattern tests/integration/smtpSend.test.js
// uses for reconciliation.tick()) rather than waiting on its polling loop.
// INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const { createShutdownController } = require("../../src/utils/gracefulShutdown");
const { getRole } = require("../../src/roles");
const { createRepositories } = require("../../src/repositories");
const { createCredentialEncryption } = require("../../src/security/credentialEncryption");
const { LEGACY_KEY_ID } = require("../../src/security/encryptionKeyring");
const { createWebhookProcessorService } = require("../../src/services/webhookProcessor.service");
const { SIGNATURE_HEADER } = require("../../src/webhooks/providers/test.webhookAdapter");
const { testEnvSource, VALID_TOKEN } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";

const TABLES = [
    "email_suppressions",
    "email_webhook_events",
    "email_sender_identities",
    "email_provider_configs",
    "email_status_transitions",
    "email_idempotency_keys",
    "email_outbox",
    "email_delivery_attempts",
    "email_recipients",
    "email_messages",
];

const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });
const repositories = createRepositories();

let env;
let db;
let api;
let shutdown;
let url;
let credentialEncryption;

const SCOPE_A = { tenantId: "501", organizationId: "601" };
const SCOPE_B = { tenantId: "502", organizationId: "602" };
const H = (scope, overrides = {}) => ({ Authorization: `Bearer ${VALID_TOKEN}`, "Content-Type": "application/json", "X-Tenant-Id": scope.tenantId, "X-Organization-Id": scope.organizationId, ...overrides });

let keySeq = 0;
const key = (label) => `wh-${label}-${Date.now()}-${(keySeq += 1)}`;

const post = async (path, headers, body) => {
    const res = await fetch(`${url}${path}`, { method: "POST", headers, body: JSON.stringify(body ?? {}) });
    return { status: res.status, json: await res.json() };
};
const get = async (path, headers) => {
    const res = await fetch(`${url}${path}`, { headers });
    return { status: res.status, json: await res.json() };
};

test.before(async () => {
    if (!enabled) return;
    env = loadEnv({ source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, PORT: "0", REDIS_KEY_PREFIX: "triostack:email:itest-webhooks", STARTUP_DEPENDENCY_TIMEOUT_MS: "5000" }), loadDotenv: false });
    credentialEncryption = createCredentialEncryption(env.SECRET_ENCRYPTION_KEY);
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

/** A provider config using the 'test' webhook-only provider_code (migration 007 seed), with its webhook secret issued. Not a send-capable config -- exists purely to exercise the webhook pipeline. */
const createTestWebhookProvider = async (scope) => {
    const catalog = await repositories.providerCatalog.findByCode(db, { providerCode: "test" });
    const row = await repositories.providerConfigs.insert(db, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        actorType: "SYSTEM",
        providerCatalogId: catalog.id,
        providerCode: "test",
        displayName: "Webhook Test Fixture",
        encryptedConfig: credentialEncryption.encrypt("{}"),
        encryptionKeyId: LEGACY_KEY_ID,
        secretFingerprint: "n/a",
        priority: 999,
        active: true,
        isDefault: false,
    });
    const secretResponse = await post(`/internal/providers/${row.id}/webhook-secret`, H(scope));
    assert.equal(secretResponse.status, 200);
    return { providerConfigId: row.id, webhookSecret: secretResponse.json.data.webhook_secret };
};

/** A message that has already reached the provider (ACCEPTED, provider_message_id set) -- the only state real delivery-feedback webhooks are ever eligible to match against. */
const createAcceptedEmail = async (scope, { recipientEmail = `to-${key("r")}@example.com`, providerMessageId = key("pmid") } = {}) => {
    const message = await db.withTransaction(async (client) => {
        const row = await repositories.emails.insert(client, {
            tenantId: scope.tenantId, organizationId: scope.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
            eventCode: "test.event", templateCode: undefined, providerConfigId: null, senderIdentityId: null,
            classification: "STANDARD", priority: "transactional", queueName: "email-transactional",
            contentMode: "RAW", subject: "Hi", renderedHtml: "<p>hi</p>", renderedText: "hi", templateData: null, replyTo: null,
            status: "QUEUED", idempotencyKey: key("idem"), requestId: "itest", metadata: {},
        });
        await repositories.recipients.insertMany(client, { emailId: row.id, tenantId: scope.tenantId, organizationId: scope.organizationId, recipients: [{ type: "TO", email: recipientEmail, normalized: recipientEmail.toLowerCase(), name: null }] });
        return row;
    });
    await db.query("UPDATE email_messages SET status = 'ACCEPTED', provider = 'smtp', provider_message_id = $2, provider_submitted_at = now(), provider_accepted_at = now() WHERE id = $1", [message.id, providerMessageId]);
    await db.query("UPDATE email_recipients SET status = 'ACCEPTED', accepted_at = now() WHERE email_id = $1", [message.id]);
    return { emailId: message.id, providerMessageId, recipientEmail };
};

const sign = (secret, bodyString) => crypto.createHmac("sha256", secret).update(bodyString).digest("hex");

const sendWebhook = async ({ providerConfigId, webhookSecret, events }) => {
    const bodyString = JSON.stringify(Array.isArray(events) ? events : [events]);
    const res = await fetch(`${url}/webhooks/providers/test/${providerConfigId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", [SIGNATURE_HEADER]: sign(webhookSecret, bodyString) },
        body: bodyString,
    });
    return { status: res.status, json: await res.json() };
};

const processor = () => createWebhookProcessorService({ env, logger, db, repositories });
const recipientRow = async (emailId) => (await db.query("SELECT * FROM email_recipients WHERE email_id = $1", [emailId])).rows[0];
const messageRow = async (emailId) => (await db.query("SELECT * FROM email_messages WHERE id = $1", [emailId])).rows[0];

test("hard bounce -> auto-suppression -> the next send to that address is rejected, never QUEUED", { skip }, async () => {
    const { providerConfigId, webhookSecret } = await createTestWebhookProvider(SCOPE_A);
    const { emailId, providerMessageId, recipientEmail } = await createAcceptedEmail(SCOPE_A);

    const sent = await sendWebhook({ providerConfigId, webhookSecret, events: { type: "hard_bounce", event_id: key("evt"), message_id: providerMessageId, recipient: recipientEmail, occurred_at: new Date().toISOString(), reason: "mailbox does not exist" } });
    assert.equal(sent.status, 200);
    assert.equal(sent.json.data.received, 1);

    const result = await processor().tick();
    assert.equal(result.processed, 1);

    const recipient = await recipientRow(emailId);
    assert.equal(recipient.status, "BOUNCED");
    assert.ok(recipient.bounced_at);

    const message = await messageRow(emailId);
    assert.equal(message.status, "BOUNCED");

    const suppressions = await get("/internal/suppressions", H(SCOPE_A));
    assert.equal(suppressions.json.data.items.length, 1);
    assert.equal(suppressions.json.data.items[0].reason, "BOUNCE");
    assert.equal(suppressions.json.data.items[0].normalized_email, recipientEmail.toLowerCase());

    // The critical acceptance-time enforcement: a single-recipient send to
    // this now-suppressed address must be rejected outright, never QUEUED.
    const rejected = await post("/internal/emails", H(SCOPE_A, { "Idempotency-Key": key("idem") }), {
        recipients: [{ type: "to", email: recipientEmail }],
        subject: "Should never queue",
        html: "<p>x</p>",
        priority: "transactional",
    });
    assert.equal(rejected.status, 422);
    // Phase 11: a caller (Notification Service) must be able to tell
    // "suppressed" apart from "invalid template data" by error.code alone,
    // never by matching on the message string.
    assert.equal(rejected.json.error.code, "SUPPRESSED");
});

test("complaint -> auto-suppression, same as a hard bounce", { skip }, async () => {
    const { providerConfigId, webhookSecret } = await createTestWebhookProvider(SCOPE_A);
    const { emailId, providerMessageId, recipientEmail } = await createAcceptedEmail(SCOPE_A);

    await sendWebhook({ providerConfigId, webhookSecret, events: { type: "complaint", event_id: key("evt"), message_id: providerMessageId, recipient: recipientEmail, occurred_at: new Date().toISOString() } });
    await processor().tick();

    const recipient = await recipientRow(emailId);
    assert.equal(recipient.status, "COMPLAINED");
    assert.ok(recipient.complained_at);

    const suppressions = await get(`/internal/suppressions?search=${encodeURIComponent(recipientEmail)}`, H(SCOPE_A));
    assert.equal(suppressions.json.data.items.some((s) => s.reason === "COMPLAINT"), true);
});

test("soft bounce does NOT auto-suppress and does NOT mutate recipient status (non-terminal, conservative default)", { skip }, async () => {
    const { providerConfigId, webhookSecret } = await createTestWebhookProvider(SCOPE_A);
    const { emailId, providerMessageId, recipientEmail } = await createAcceptedEmail(SCOPE_A);

    await sendWebhook({ providerConfigId, webhookSecret, events: { type: "soft_bounce", event_id: key("evt"), message_id: providerMessageId, recipient: recipientEmail, occurred_at: new Date().toISOString() } });
    await processor().tick();

    const recipient = await recipientRow(emailId);
    // A soft bounce is temporary: the provider may still deliver on retry, so
    // it must never be written to email_recipients.status the way a hard
    // bounce is -- doing so would permanently block a later legitimate
    // DELIVERED (BOUNCED/DELIVERED are mutually exclusive by design). See the
    // next test for the end-to-end proof that DELIVERED still applies after it.
    assert.equal(recipient.status, "ACCEPTED");
    assert.equal(recipient.bounced_at, null);

    const suppressions = await get(`/internal/suppressions?search=${encodeURIComponent(recipientEmail)}`, H(SCOPE_A));
    assert.equal(suppressions.json.data.items.length, 0);
});

test("a soft bounce followed by a legitimate DELIVERED still applies -- a temporary failure never permanently blocks delivery", { skip }, async () => {
    const { providerConfigId, webhookSecret } = await createTestWebhookProvider(SCOPE_A);
    const { emailId, providerMessageId, recipientEmail } = await createAcceptedEmail(SCOPE_A);
    const now = Date.now();

    await sendWebhook({ providerConfigId, webhookSecret, events: { type: "soft_bounce", event_id: key("evt"), message_id: providerMessageId, recipient: recipientEmail, occurred_at: new Date(now).toISOString() } });
    await processor().tick();
    assert.equal((await recipientRow(emailId)).status, "ACCEPTED");

    await sendWebhook({ providerConfigId, webhookSecret, events: { type: "delivered", event_id: key("evt"), message_id: providerMessageId, recipient: recipientEmail, occurred_at: new Date(now + 60000).toISOString() } });
    await processor().tick();

    const recipient = await recipientRow(emailId);
    assert.equal(recipient.status, "DELIVERED");
    assert.ok(recipient.delivered_at);
});

test("duplicate webhook delivery: the same event id processed twice never double-applies (idempotent)", { skip }, async () => {
    const { providerConfigId, webhookSecret } = await createTestWebhookProvider(SCOPE_A);
    const { emailId, providerMessageId, recipientEmail } = await createAcceptedEmail(SCOPE_A);
    const eventId = key("evt");
    const event = { type: "hard_bounce", event_id: eventId, message_id: providerMessageId, recipient: recipientEmail, occurred_at: new Date().toISOString() };

    const first = await sendWebhook({ providerConfigId, webhookSecret, events: event });
    assert.equal(first.json.data.events[0].duplicate, false);
    const second = await sendWebhook({ providerConfigId, webhookSecret, events: event });
    assert.equal(second.json.data.events[0].duplicate, true);

    await processor().tick();
    await processor().tick();

    const suppressions = await get(`/internal/suppressions?search=${encodeURIComponent(recipientEmail)}`, H(SCOPE_A));
    assert.equal(suppressions.json.data.items.length, 1, "exactly one suppression row, never duplicated");

    const events = await get(`/internal/webhook-events?recipient_email=${encodeURIComponent(recipientEmail.toLowerCase())}`, H(SCOPE_A));
    assert.equal(events.json.data.items.length, 1, "the duplicate delivery never created a second stored event");
});

test("out-of-order: a stale event never downgrades an already-applied DELIVERED", { skip }, async () => {
    const { providerConfigId, webhookSecret } = await createTestWebhookProvider(SCOPE_A);
    const { emailId, providerMessageId, recipientEmail } = await createAcceptedEmail(SCOPE_A);
    const now = Date.now();

    await sendWebhook({ providerConfigId, webhookSecret, events: { type: "delivered", event_id: key("evt"), message_id: providerMessageId, recipient: recipientEmail, occurred_at: new Date(now).toISOString() } });
    await processor().tick();
    assert.equal((await recipientRow(emailId)).status, "DELIVERED");

    // A late-arriving, older-timestamped bounce must never overwrite it.
    await sendWebhook({ providerConfigId, webhookSecret, events: { type: "hard_bounce", event_id: key("evt"), message_id: providerMessageId, recipient: recipientEmail, occurred_at: new Date(now - 60000).toISOString() } });
    await processor().tick();

    const recipient = await recipientRow(emailId);
    assert.equal(recipient.status, "DELIVERED", "a stale bounce must never downgrade an already-applied DELIVERED");
});

test("complaint-after-delivered is a legitimate transition", { skip }, async () => {
    const { providerConfigId, webhookSecret } = await createTestWebhookProvider(SCOPE_A);
    const { emailId, providerMessageId, recipientEmail } = await createAcceptedEmail(SCOPE_A);
    const now = Date.now();

    await sendWebhook({ providerConfigId, webhookSecret, events: { type: "delivered", event_id: key("evt"), message_id: providerMessageId, recipient: recipientEmail, occurred_at: new Date(now).toISOString() } });
    await processor().tick();
    assert.equal((await recipientRow(emailId)).status, "DELIVERED");

    await sendWebhook({ providerConfigId, webhookSecret, events: { type: "complaint", event_id: key("evt"), message_id: providerMessageId, recipient: recipientEmail, occurred_at: new Date(now + 60000).toISOString() } });
    await processor().tick();

    assert.equal((await recipientRow(emailId)).status, "COMPLAINED");
});

test("wrong-scope isolation: a webhook cannot affect another tenant's message, and its suppression never crosses scope", { skip }, async () => {
    const providerA = await createTestWebhookProvider(SCOPE_A);
    const emailInB = await createAcceptedEmail(SCOPE_B, { providerMessageId: key("cross-pmid") });

    // Deliberately reference SCOPE_B's provider_message_id through SCOPE_A's
    // provider config -- the webhook processor derives scope from the
    // provider config, so it must never find/mutate SCOPE_B's message.
    await sendWebhook({ providerConfigId: providerA.providerConfigId, webhookSecret: providerA.webhookSecret, events: { type: "hard_bounce", event_id: key("evt"), message_id: emailInB.providerMessageId, recipient: emailInB.recipientEmail, occurred_at: new Date().toISOString() } });
    await processor().tick();

    const recipient = await recipientRow(emailInB.emailId);
    assert.equal(recipient.status, "ACCEPTED", "SCOPE_B's recipient must be untouched by a webhook scoped to SCOPE_A");

    const bSuppressions = await get("/internal/suppressions", H(SCOPE_B));
    assert.equal(bSuppressions.json.data.items.length, 0);
});

test("manual suppression + release: a manually suppressed address blocks sends, and releasing it allows sending again", { skip }, async () => {
    const email = `manual-${key("m")}@example.com`;

    const created = await post("/internal/suppressions", H(SCOPE_A), { email, note: "support ticket #123" });
    assert.equal(created.status, 201);
    assert.equal(created.json.data.reason, "MANUAL");
    assert.equal(created.json.data.active, true);

    const rejected = await post("/internal/emails", H(SCOPE_A, { "Idempotency-Key": key("idem") }), { recipients: [{ type: "to", email }], subject: "x", html: "<p>x</p>", priority: "transactional" });
    assert.equal(rejected.status, 422);
    assert.equal(rejected.json.error.code, "SUPPRESSED");

    const released = await post(`/internal/suppressions/${created.json.data.id}/release`, H(SCOPE_A), { release_reason: "confirmed re-opt-in" });
    assert.equal(released.status, 200);
    assert.equal(released.json.data.active, false);

    const accepted = await post("/internal/emails", H(SCOPE_A, { "Idempotency-Key": key("idem2") }), { recipients: [{ type: "to", email }], subject: "x", html: "<p>x</p>", priority: "transactional" });
    assert.equal(accepted.status, 202);
});

test("multi-recipient send with one suppressed address: the suppressed recipient is skipped, the others are still queued (per-recipient truth preserved)", { skip }, async () => {
    const suppressedEmail = `multi-suppressed-${key("m")}@example.com`;
    const okEmail = `multi-ok-${key("m")}@example.com`;
    await post("/internal/suppressions", H(SCOPE_A), { email: suppressedEmail });

    const res = await post("/internal/emails", H(SCOPE_A, { "Idempotency-Key": key("idem") }), {
        recipients: [
            { type: "to", email: okEmail },
            { type: "cc", email: suppressedEmail },
        ],
        subject: "x",
        html: "<p>x</p>",
        priority: "transactional",
    });
    assert.equal(res.status, 202);

    const recipients = (await db.query("SELECT email_address, status, suppressed_reason FROM email_recipients WHERE email_id = $1 ORDER BY recipient_type", [res.json.data.email_id])).rows;
    const ok = recipients.find((r) => r.email_address === okEmail);
    const suppressed = recipients.find((r) => r.email_address === suppressedEmail);
    assert.equal(ok.status, "PENDING");
    assert.equal(suppressed.status, "SUPPRESSED");
    assert.equal(suppressed.suppressed_reason, "MANUAL");
});
