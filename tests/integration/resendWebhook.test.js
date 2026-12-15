// Workstream 4 end-to-end: creates a REAL "resend" provider config through
// the public /internal/providers API (exercising providerConfigKit.registry.js's
// dispatch, not a raw repository insert), issues an EXTERNALLY-provided
// webhook secret (the Resend/Svix way -- see providerConfig.service.js#setWebhookSecret's
// doc comment), sends a properly Svix-signed webhook, and confirms it flows
// through the exact same durable pipeline webhookDelivery.test.js already
// proves for the "test" adapter: verify -> persist -> process -> correlate by
// provider_message_id -> canonical state machine -> suppression.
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
const { createWebhookProcessorService } = require("../../src/services/webhookProcessor.service");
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

const SCOPE_A = { tenantId: "701", organizationId: "801" };
const H = (scope, overrides = {}) => ({ Authorization: `Bearer ${VALID_TOKEN}`, "Content-Type": "application/json", "X-Tenant-Id": scope.tenantId, "X-Organization-Id": scope.organizationId, ...overrides });

let keySeq = 0;
const key = (label) => `resend-wh-${label}-${Date.now()}-${(keySeq += 1)}`;

const post = async (path, headers, body) => {
    const res = await fetch(`${url}${path}`, { method: "POST", headers, body: JSON.stringify(body ?? {}) });
    return { status: res.status, json: await res.json() };
};

test.before(async () => {
    if (!enabled) return;
    env = loadEnv({ source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, PORT: "0", REDIS_KEY_PREFIX: "triostack:email:itest-resend-webhooks", STARTUP_DEPENDENCY_TIMEOUT_MS: "5000" }), loadDotenv: false });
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

/** Creates a real "resend" provider config through the public admin API, then issues an EXTERNALLY-provided webhook secret (the Svix "whsec_..." shape a real Resend endpoint would actually generate). */
const createResendProvider = async (scope) => {
    const created = await post("/internal/providers", H(scope), {
        provider_code: "resend",
        display_name: "Resend (integration test)",
        config: { apiKey: "re_test_key_1234567890" },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.data.provider_code, "resend");
    assert.equal(created.json.data.password_configured, true);

    const webhookSecret = `whsec_${crypto.randomBytes(24).toString("base64")}`;
    const secretResponse = await post(`/internal/providers/${created.json.data.id}/webhook-secret`, H(scope), { webhook_secret: webhookSecret });
    assert.equal(secretResponse.status, 200);
    assert.equal(secretResponse.json.data.webhook_secret, webhookSecret);

    return { providerConfigId: created.json.data.id, webhookSecret };
};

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
    await db.query("UPDATE email_messages SET status = 'ACCEPTED', provider = 'resend', provider_message_id = $2, provider_submitted_at = now(), provider_accepted_at = now() WHERE id = $1", [message.id, providerMessageId]);
    await db.query("UPDATE email_recipients SET status = 'ACCEPTED', accepted_at = now() WHERE email_id = $1", [message.id]);
    return { emailId: message.id, providerMessageId, recipientEmail };
};

/** Real Svix signing -- the exact scheme resend.webhookAdapter.js#verifyWebhook checks against. */
const signSvix = ({ webhookSecret, bodyString, svixId = key("msg"), svixTimestamp = String(Math.floor(Date.now() / 1000)) }) => {
    const secretBytes = Buffer.from(webhookSecret.replace(/^whsec_/, ""), "base64");
    const signature = crypto.createHmac("sha256", secretBytes).update(`${svixId}.${svixTimestamp}.${bodyString}`).digest("base64");
    return { "svix-id": svixId, "svix-timestamp": svixTimestamp, "svix-signature": `v1,${signature}` };
};

const sendResendWebhook = async ({ providerConfigId, webhookSecret, event }) => {
    const bodyString = JSON.stringify(event);
    const headers = { "Content-Type": "application/json", ...signSvix({ webhookSecret, bodyString }) };
    const res = await fetch(`${url}/webhooks/providers/resend/${providerConfigId}`, { method: "POST", headers, body: bodyString });
    return { status: res.status, json: await res.json() };
};

const processor = () => createWebhookProcessorService({ env, logger, db, repositories });
const recipientRow = async (emailId) => (await db.query("SELECT * FROM email_recipients WHERE email_id = $1", [emailId])).rows[0];
const messageRow = async (emailId) => (await db.query("SELECT * FROM email_messages WHERE id = $1", [emailId])).rows[0];

test("Resend delivered event -> DELIVERED, correlated purely by provider_message_id", { skip }, async () => {
    const { providerConfigId, webhookSecret } = await createResendProvider(SCOPE_A);
    const { emailId, providerMessageId, recipientEmail } = await createAcceptedEmail(SCOPE_A);

    const sent = await sendResendWebhook({
        providerConfigId,
        webhookSecret,
        event: { type: "email.delivered", id: key("evt"), created_at: new Date().toISOString(), data: { email_id: providerMessageId, to: [recipientEmail] } },
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.json.data.received, 1);

    const result = await processor().tick();
    assert.equal(result.processed, 1);

    const recipient = await recipientRow(emailId);
    assert.equal(recipient.status, "DELIVERED");
    const message = await messageRow(emailId);
    assert.equal(message.status, "DELIVERED");
});

test("Resend hard-bounce event -> BOUNCED -> auto-suppression, same canonical pipeline as every other provider", { skip }, async () => {
    const { providerConfigId, webhookSecret } = await createResendProvider(SCOPE_A);
    const { emailId, providerMessageId, recipientEmail } = await createAcceptedEmail(SCOPE_A);

    const sent = await sendResendWebhook({
        providerConfigId,
        webhookSecret,
        event: { type: "email.bounced", id: key("evt"), created_at: new Date().toISOString(), data: { email_id: providerMessageId, to: [recipientEmail], bounce: { type: "Permanent" } } },
    });
    assert.equal(sent.status, 200);

    const result = await processor().tick();
    assert.equal(result.processed, 1);

    const recipient = await recipientRow(emailId);
    assert.equal(recipient.status, "BOUNCED");
    const message = await messageRow(emailId);
    assert.equal(message.status, "BOUNCED");

    const suppressions = await fetch(`${url}/internal/suppressions`, { headers: H(SCOPE_A) }).then((r) => r.json());
    assert.equal(suppressions.data.items.length, 1);
    assert.equal(suppressions.data.items[0].reason, "BOUNCE");
    assert.equal(suppressions.data.items[0].normalized_email, recipientEmail.toLowerCase());
});

test("an incorrectly signed Resend webhook is rejected before ever reaching persistence", { skip }, async () => {
    const { providerConfigId } = await createResendProvider(SCOPE_A);
    const bodyString = JSON.stringify({ type: "email.delivered", id: key("evt"), data: { email_id: "whatever" } });
    const res = await fetch(`${url}/webhooks/providers/resend/${providerConfigId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "svix-id": "msg_x", "svix-timestamp": String(Math.floor(Date.now() / 1000)), "svix-signature": "v1,not-a-real-signature" },
        body: bodyString,
    });
    assert.equal(res.status, 401);
});

test("a Resend hard-bounce event arriving AFTER a DELIVERED for the same recipient never downgrades it (terminal-conflict protection, same rule as every other provider)", { skip }, async () => {
    const { providerConfigId, webhookSecret } = await createResendProvider(SCOPE_A);
    const { emailId, providerMessageId, recipientEmail } = await createAcceptedEmail(SCOPE_A);

    const now = Date.now();
    const delivered = await sendResendWebhook({
        providerConfigId,
        webhookSecret,
        event: { type: "email.delivered", id: key("evt"), created_at: new Date(now).toISOString(), data: { email_id: providerMessageId, to: [recipientEmail] } },
    });
    assert.equal(delivered.status, 200);
    await processor().tick();
    assert.equal((await recipientRow(emailId)).status, "DELIVERED");

    // An older-timestamped bounce arriving after DELIVERED must never
    // overwrite it -- deliveryStateMachine.js's terminal-conflict rule
    // (DELIVERED/BOUNCED are mutually exclusive, neither ever overwrites
    // the other) applies identically regardless of which provider sent it.
    const lateBounce = await sendResendWebhook({
        providerConfigId,
        webhookSecret,
        event: { type: "email.bounced", id: key("evt"), created_at: new Date(now - 60_000).toISOString(), data: { email_id: providerMessageId, to: [recipientEmail], bounce: { type: "Permanent" } } },
    });
    assert.equal(lateBounce.status, 200);
    await processor().tick();

    const recipient = await recipientRow(emailId);
    assert.equal(recipient.status, "DELIVERED");
});
