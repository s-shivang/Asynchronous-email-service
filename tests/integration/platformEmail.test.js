// Phase 15 (Workstream 2, Platform/System Email). Full real pipeline: real
// email-api role, real PostgreSQL, real Redis/BullMQ worker, real Mailpit --
// no test doubles anywhere in the send path itself (only the HTTP layer is
// exercised through the real role, exactly like sendApi.test.js).
// INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const { createRedisConnection } = require("../../src/queue/connection");
const { createQueueRegistry } = require("../../src/queue/queueFactory");
const { createWorker } = require("../../src/queue/workerFactory");
const { QUEUE_NAMES } = require("../../src/config/queues");
const { createRepositories } = require("../../src/repositories");
const { createOutboxPublisherService } = require("../../src/services/outboxPublisher.service");
const { createDeliveryAttemptService } = require("../../src/services/deliveryAttempt.service");
const { createEmailWorkerService } = require("../../src/services/emailWorker.service");
const { createSmtpEmailExecutor } = require("../../src/execution/smtpEmailExecutor");
const { createProviderRegistry } = require("../../src/providers/provider.registry");
const { createTransportCache } = require("../../src/providers/smtp/smtp.transportFactory");
const { createTemplateService } = require("../../src/services/template.service");
const { createProviderConfigService } = require("../../src/services/providerConfig.service");
const { createSenderIdentityService } = require("../../src/services/senderIdentity.service");
const { createShutdownController } = require("../../src/utils/gracefulShutdown");
const { getRole } = require("../../src/roles");
const { testEnvSource, IDENTITY_TOKEN } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";
const MAILPIT_UI_URL = process.env.MAILPIT_UI_URL || "http://127.0.0.1:8025";

const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });
const repositories = createRepositories();

let env;
let db;
let redis;
let queues;
let api;
let shutdown;
let url;
let keySeq = 0;
const key = (label) => `itest-platform:${label}:${Date.now()}:${(keySeq += 1)}`;
const emailSafeKey = (label) => key(label).replace(/:/g, "-");

const TABLES = ["email_sender_identities", "email_provider_configs", "email_status_transitions", "email_idempotency_keys", "email_outbox", "email_delivery_attempts", "email_recipients", "email_messages"];
const TEMPLATE_TABLES = ["email_template_versions", "email_templates"];

const H = (overrides = {}) => ({ Authorization: `Bearer ${IDENTITY_TOKEN}`, "Content-Type": "application/json", ...overrides });
const post = async (path, headers, body) => {
    const res = await fetch(`${url}${path}`, { method: "POST", headers, body: JSON.stringify(body ?? {}) });
    return { status: res.status, headers: res.headers, json: await res.json() };
};

test.before(async () => {
    if (!enabled) return;
    env = loadEnv({
        source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, PORT: "0", REDIS_KEY_PREFIX: "triostack:email:itest-platform", STARTUP_DEPENDENCY_TIMEOUT_MS: "5000", INTERNAL_SERVICE_TOKEN_IDENTITY: IDENTITY_TOKEN }),
        loadDotenv: false,
    });
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    await db.query(`TRUNCATE ${TEMPLATE_TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    redis = createRedisConnection({ env, logger, name: "itest-platform" });
    await redis.connect();
    const staleKeys = await redis.client.keys(`${env.REDIS_KEY_PREFIX}:*`);
    if (staleKeys.length) await redis.client.del(...staleKeys);
    queues = createQueueRegistry({ env, logger, connection: redis });
    await queues.init();
    await fetch(`${MAILPIT_UI_URL}/api/v1/messages`, { method: "DELETE" });

    // Seed the governed PLATFORM template (spec 2.3: identity-service
    // supplies variables only; Email Service owns template/rendering).
    const templateService = createTemplateService({ env, logger, db, repositories });
    const platformScopeCtx = { tenantId: null, organizationId: null, userId: null, actorType: "SYSTEM" };
    const created = await templateService.create({ scope: platformScopeCtx, body: { scope_type: "PLATFORM", template_code: "auth_password_reset", name: "Password reset (seed)" } });
    await templateService.updateVersion({
        id: created.template.id,
        versionId: created.draft_version.id,
        scope: platformScopeCtx,
        body: {
            subject_template: "Reset your password",
            designer_schema: { version: 1, blocks: [{ id: "t", type: "text", props: { text: "Your reset code is {{reset_code}}" } }] },
            variable_schema: { type: "object", required: ["reset_code"], properties: { reset_code: { type: "string" } } },
        },
    });
    await templateService.publish({ id: created.template.id, scope: platformScopeCtx });

    // Seed the PLATFORM provider config + sender -- Triostack's OWN system
    // mail account, tenant_id = organization_id = NULL, never a fake
    // tenant_id = 1 (spec: "Don't create tenant_id = 1... as a fake
    // platform tenant").
    const providerConfigService = createProviderConfigService({ env, logger, db, repositories, providerRegistry: createProviderRegistry({ transportCache: createTransportCache({ env, logger }) }), transportCache: createTransportCache({ env, logger }) });
    const senderIdentityService = createSenderIdentityService({ logger, db, repositories });
    const provider = await providerConfigService.create({
        scope: { tenantId: null, organizationId: null, actorType: "SYSTEM" },
        body: { provider_code: "smtp", display_name: "Triostack System Mail", config: { host: "127.0.0.1", port: 1025, secure: false }, is_default: true },
    });
    await senderIdentityService.create({
        scope: { tenantId: null, organizationId: null, actorType: "SYSTEM" },
        body: { provider_config_id: provider.id, display_name: "Triostack Security", email_address: "security@triostack.example", active: true, is_default: true },
    });

    shutdown = createShutdownController({ logger, timeoutMs: 10000, exit: () => {} });
    api = await getRole("email-api").start({ env, logger, shutdown });
    url = `http://127.0.0.1:${api.server.address().port}`;
});
test.after(async () => {
    if (!enabled) return;
    await shutdown.shutdown("test");
    await queues.closeAll();
    await redis.close();
    await db.close();
});

const runWorkerOnce = async ({ waitMs = 3500 } = {}) => {
    const executor = createSmtpEmailExecutor({ env, logger, db, providerRegistry: createProviderRegistry({ transportCache: createTransportCache({ env, logger }) }) });
    const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db, repositories });
    const emailWorkerService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService, workerId: `itest-platform:${key("w")}`, resolveExecutor: () => executor });
    const connection = createRedisConnection({ env, logger, name: `itest-platform-worker:${key("c")}` });
    await connection.connect();
    const handle = createWorker({ env, logger, connection, queueName: QUEUE_NAMES.CRITICAL, processor: (job) => emailWorkerService.processJob(job), concurrency: 5 });
    handle.start();
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    await handle.close();
    await connection.close();
};

test("a genuine platform system email is accepted PLATFORM-scoped -- never a fake tenant_id = 1", { skip }, async () => {
    const recipientEmail = `reset-${emailSafeKey("r")}@example.com`;
    const res = await post("/internal/platform/emails", H({ "Idempotency-Key": key("reset") }), { template_code: "auth_password_reset", recipient: { email: recipientEmail }, variables: { reset_code: "654321" } });
    assert.equal(res.status, 202);
    const emailId = res.json.data.email_id;

    const row = (await db.query("SELECT * FROM email_messages WHERE id = $1", [emailId])).rows[0];
    assert.equal(row.scope_type, "PLATFORM");
    assert.equal(row.tenant_id, null);
    assert.equal(row.organization_id, null);
    assert.equal(row.classification, "STANDARD");
    assert.equal(row.priority, "critical");
    assert.equal(row.queue_name, "email-critical");
    assert.equal(row.content_mode, "TEMPLATE");
    assert.equal(row.actor_type, "SYSTEM");

    const recipients = (await db.query("SELECT * FROM email_recipients WHERE email_id = $1", [emailId])).rows;
    assert.equal(recipients.length, 1);
    assert.equal(recipients[0].tenant_id, null);
    assert.equal(recipients[0].organization_id, null);
    assert.equal(recipients[0].normalized_email, recipientEmail.toLowerCase());
});

test("full pipeline: the platform email is actually delivered through real SMTP to Mailpit with the variable rendered in, never touching a tenant's own template/provider", { skip }, async () => {
    const recipientEmail = `pipeline-${emailSafeKey("r")}@example.com`;
    const res = await post("/internal/platform/emails", H({ "Idempotency-Key": key("pipeline") }), { template_code: "auth_password_reset", recipient: { email: recipientEmail }, variables: { reset_code: "111222" } });
    assert.equal(res.status, 202);
    const emailId = res.json.data.email_id;

    await createOutboxPublisherService({ env, logger, db, queues, publisherId: `itest:${key("pub")}` }).tick();
    await runWorkerOnce();

    const row = (await db.query("SELECT status FROM email_messages WHERE id = $1", [emailId])).rows[0];
    assert.equal(row.status, "ACCEPTED");

    const searchRes = await fetch(`${MAILPIT_UI_URL}/api/v1/search?query=${encodeURIComponent(`to:${recipientEmail}`)}`);
    const searchBody = await searchRes.json();
    const summary = searchBody.messages && searchBody.messages[0];
    assert.ok(summary, "message must be visible in Mailpit");
    assert.equal(summary.Subject, "Reset your password");

    const fullRes = await fetch(`${MAILPIT_UI_URL}/api/v1/message/${summary.ID}`);
    const full = await fullRes.json();
    assert.ok(full.Text.includes("111222"), "the rendered body must contain the reset_code variable value");
});

test("replay: the SAME Idempotency-Key returns the same email (200, Idempotent-Replay), never a second send", { skip }, async () => {
    const idempotencyKey = key("replay");
    const recipientEmail = `replay-${emailSafeKey("r")}@example.com`;
    const first = await post("/internal/platform/emails", H({ "Idempotency-Key": idempotencyKey }), { template_code: "auth_password_reset", recipient: { email: recipientEmail }, variables: { reset_code: "333444" } });
    assert.equal(first.status, 202);

    const second = await post("/internal/platform/emails", H({ "Idempotency-Key": idempotencyKey }), { template_code: "auth_password_reset", recipient: { email: recipientEmail }, variables: { reset_code: "333444" } });
    assert.equal(second.status, 200);
    assert.equal(second.headers.get("idempotent-replay"), "true");
    assert.equal(second.json.data.email_id, first.json.data.email_id);

    assert.equal(Number((await db.query("SELECT count(*)::int n FROM email_messages WHERE id = $1", [first.json.data.email_id])).rows[0].n), 1);
});

test("idempotency is keyed on the reset ATTEMPT (Idempotency-Key), never the recipient address -- a different variables payload under the SAME key is a 409, a genuinely new attempt (new key) for the SAME recipient is a brand-new email", { skip }, async () => {
    const idempotencyKey = key("attempt");
    const recipientEmail = `attempt-${emailSafeKey("r")}@example.com`;
    const first = await post("/internal/platform/emails", H({ "Idempotency-Key": idempotencyKey }), { template_code: "auth_password_reset", recipient: { email: recipientEmail }, variables: { reset_code: "555555" } });
    assert.equal(first.status, 202);

    const conflicting = await post("/internal/platform/emails", H({ "Idempotency-Key": idempotencyKey }), { template_code: "auth_password_reset", recipient: { email: recipientEmail }, variables: { reset_code: "DIFFERENT" } });
    assert.equal(conflicting.status, 409);
    assert.equal(conflicting.json.error.code, "IDEMPOTENCY_CONFLICT");

    // A genuinely new reset attempt (its own new key) for the SAME person is
    // never conflated with the first -- proves idempotency is NOT keyed on
    // the recipient email address.
    const secondAttempt = await post("/internal/platform/emails", H({ "Idempotency-Key": key("attempt2") }), { template_code: "auth_password_reset", recipient: { email: recipientEmail }, variables: { reset_code: "666666" } });
    assert.equal(secondAttempt.status, 202);
    assert.notEqual(secondAttempt.json.data.email_id, first.json.data.email_id);
});

test("scope isolation: a platform email is invisible to a tenant-scoped admin read, and tenant email_messages counts are unaffected by platform sends", { skip }, async () => {
    const before = Number((await db.query("SELECT count(*)::int n FROM email_messages WHERE scope_type = 'TENANT_ORG'")).rows[0].n);
    const res = await post("/internal/platform/emails", H({ "Idempotency-Key": key("isolation") }), { template_code: "auth_password_reset", recipient: { email: `isolation-${emailSafeKey("r")}@example.com` }, variables: { reset_code: "777777" } });
    assert.equal(res.status, 202);
    const after = Number((await db.query("SELECT count(*)::int n FROM email_messages WHERE scope_type = 'TENANT_ORG'")).rows[0].n);
    assert.equal(after, before, "a platform send must never be counted as/mixed into TENANT_ORG scoped rows");

    // GET /internal/emails/:id (bff, tenant-scoped) must not find a platform
    // email under ANY tenant/org -- it was never inserted with tenant_id/
    // organization_id set to anything a tenant header could match.
    const emailId = res.json.data.email_id;
    const tenantLookup = await fetch(`${url}/internal/emails/${emailId}`, { headers: { Authorization: `Bearer ${IDENTITY_TOKEN}` } });
    assert.notEqual(tenantLookup.status, 200);
});
