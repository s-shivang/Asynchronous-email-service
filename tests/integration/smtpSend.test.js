// Full pipeline against REAL PostgreSQL, REAL Redis/BullMQ, REAL worker
// role internals, and REAL Mailpit (no test-double executor anywhere in
// this file). INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
//
// MAILPIT_UI_URL can override the default http://127.0.0.1:8025 (matches
// docker-compose.yml's COMPOSE_MAILPIT_UI_PORT).
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const { createRedisConnection } = require("../../src/queue/connection");
const { createQueueRegistry } = require("../../src/queue/queueFactory");
const { createWorker } = require("../../src/queue/workerFactory");
const { QUEUE_NAMES, buildJobId, JOB_NAMES } = require("../../src/config/queues");
const { createRepositories } = require("../../src/repositories");
const { createOutboxPublisherService } = require("../../src/services/outboxPublisher.service");
const { createDeliveryAttemptService } = require("../../src/services/deliveryAttempt.service");
const { createEmailWorkerService } = require("../../src/services/emailWorker.service");
const { createProviderConfigService } = require("../../src/services/providerConfig.service");
const { createSenderIdentityService } = require("../../src/services/senderIdentity.service");
const { createReconciliationService } = require("../../src/services/reconciliation.service");
const { createSmtpEmailExecutor } = require("../../src/execution/smtpEmailExecutor");
const { createProviderRegistry } = require("../../src/providers/provider.registry");
const { createTransportCache } = require("../../src/providers/smtp/smtp.transportFactory");
const { testEnvSource } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";
const MAILPIT_UI_URL = process.env.MAILPIT_UI_URL || "http://127.0.0.1:8025";

const env = enabled
    ? loadEnv({
          source: testEnvSource({
              DATABASE_URL: process.env.DATABASE_URL,
              REDIS_URL: process.env.REDIS_URL,
              REDIS_KEY_PREFIX: "triostack:email:itest-smtp",
              EMAIL_RETRY_JITTER_MS: "0",
              EMAIL_RETRY_BASE_DELAY_MS: "50",
              EMAIL_RETRY_MAX_DELAY_MS: "200",
              EMAIL_PROVIDER_TEST_TIMEOUT_MS: "2000",
              STARTUP_DEPENDENCY_TIMEOUT_MS: "5000",
          }),
          loadDotenv: false,
      })
    : null;

const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });
const repositories = createRepositories();

let db;
let redis;
let queues;
let keySeq = 0;
const key = (label) => `itest-smtp:${label}:${Date.now()}:${(keySeq += 1)}`;
// Sanitized for use inside an email address local-part (no ':' -- RFC 5321
// rejects it unquoted, which is exactly what tripped up Mailpit here).
const emailSafeKey = (label) => key(label).replace(/:/g, "-");
const SCOPE = { tenantId: "910", organizationId: "911" };
const OTHER_SCOPE = { tenantId: "920", organizationId: "921" };

const TABLES = ["email_sender_identities", "email_provider_configs", "email_status_transitions", "email_idempotency_keys", "email_dlq_entries", "email_outbox", "email_delivery_attempts", "email_recipients", "email_messages"];

test.before(async () => {
    if (!enabled) return;
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    redis = createRedisConnection({ env, logger, name: "itest-smtp" });
    await redis.connect();
    const staleKeys = await redis.client.keys(`${env.REDIS_KEY_PREFIX}:*`);
    if (staleKeys.length) await redis.client.del(...staleKeys);
    queues = createQueueRegistry({ env, logger, connection: redis });
    await queues.init();
    await fetch(`${MAILPIT_UI_URL}/api/v1/messages`, { method: "DELETE" });
});
test.after(async () => {
    if (!enabled) return;
    await queues.closeAll();
    await redis.close();
    await db.close();
});
test.beforeEach(() => {
    sink.lines.length = 0;
});

const providerConfigService = () =>
    createProviderConfigService({ env, logger, db, repositories, providerRegistry: createProviderRegistry({ transportCache: createTransportCache() }), transportCache: createTransportCache() });
const senderIdentityService = () => createSenderIdentityService({ logger, db, repositories });

const mailpitConfig = (overrides = {}) => ({ host: "127.0.0.1", port: 1025, secure: false, ...overrides });
const scopeCtx = (scope) => ({ tenantId: scope.tenantId, organizationId: scope.organizationId, userId: null, actorType: "SYSTEM" });

const createProvider = async (scope = SCOPE, overrides = {}) => {
    const { config: configOverrides, ...rest } = overrides;
    return providerConfigService().create({ scope: scopeCtx(scope), body: { provider_code: "smtp", display_name: "Mailpit", priority: 100, active: true, is_default: true, ...rest, config: mailpitConfig(configOverrides) } });
};

const createSender = async (scope, providerConfigId, overrides = {}) =>
    senderIdentityService().create({ scope: scopeCtx(scope), body: { provider_config_id: providerConfigId, display_name: "No Reply", email_address: `noreply-${emailSafeKey("s")}@example.com`, active: true, is_default: true, ...overrides } });

const createRawEmail = async ({ scope = SCOPE, subject = "Hello", html = "<p>hi</p>", text = "hi", recipientEmail = `to-${emailSafeKey("r")}@example.com`, providerConfigId = null, senderIdentityId = null, priority = "transactional" } = {}) =>
    db.withTransaction(async (client) => {
        const message = await repositories.emails.insert(client, {
            tenantId: scope.tenantId, organizationId: scope.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
            eventCode: "test.event", templateCode: undefined, providerConfigId, senderIdentityId,
            classification: "STANDARD", priority, queueName: priority === "critical" ? "email-critical" : "email-transactional",
            contentMode: "RAW", subject, renderedHtml: html, renderedText: text, templateData: null, replyTo: null,
            status: "QUEUED", idempotencyKey: key("idem"), requestId: "itest", metadata: {},
        });
        await repositories.recipients.insertMany(client, { emailId: message.id, tenantId: scope.tenantId, organizationId: scope.organizationId, recipients: [{ type: "TO", email: recipientEmail, normalized: recipientEmail.toLowerCase(), name: null }] });
        await repositories.statusTransitions.append(client, { emailId: message.id, tenantId: scope.tenantId, organizationId: scope.organizationId, fromStatus: null, toStatus: "QUEUED", reason: "accepted", actorType: "SERVICE", userId: null, requestId: "itest" });
        const outbox = await repositories.outbox.insertPending(client, {
            emailId: message.id, tenantId: scope.tenantId, organizationId: scope.organizationId, queueName: message.queue_name,
            jobName: JOB_NAMES.SEND_EMAIL, jobId: buildJobId.email(message.id), payload: { email_id: message.id },
        });
        return { message, outbox, recipientEmail };
    });

const emailRow = async (id) => (await db.query("SELECT * FROM email_messages WHERE id = $1", [id])).rows[0];
const attemptsFor = async (emailId) => (await db.query("SELECT * FROM email_delivery_attempts WHERE email_id = $1 ORDER BY attempt_no", [emailId])).rows;
const recipientsFor = async (emailId) => (await db.query("SELECT * FROM email_recipients WHERE email_id = $1", [emailId])).rows;
const dlqFor = async (emailId) => (await db.query("SELECT * FROM email_dlq_entries WHERE email_id = $1", [emailId])).rows;

const publishPending = async () => createOutboxPublisherService({ env, logger, db, queues, publisherId: `itest:${key("pub")}` }).tick();

const realSmtpExecutor = (envOverride = env) => createSmtpEmailExecutor({ env: envOverride, logger, db, providerRegistry: createProviderRegistry({ transportCache: createTransportCache() }) });

const runWorkerOnce = async ({ executor, envOverride = env, queueName = QUEUE_NAMES.TRANSACTIONAL, workerId = `itest-smtp:${key("w")}`, waitMs = 1200 }) => {
    const deliveryAttemptService = createDeliveryAttemptService({ env: envOverride, logger, db, repositories });
    const emailWorkerService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService, workerId, resolveExecutor: () => executor });
    const connection = createRedisConnection({ env: envOverride, logger, name: `runWorkerOnce:${workerId}` });
    await connection.connect();
    const handle = createWorker({ env: envOverride, logger, connection, queueName, processor: (job) => emailWorkerService.processJob(job), concurrency: 5 });
    handle.start();
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    await handle.close();
    await connection.close();
};

const mailpitMessageFor = async (recipientEmail) => {
    const res = await fetch(`${MAILPIT_UI_URL}/api/v1/search?query=${encodeURIComponent(`to:${recipientEmail}`)}`);
    const body = await res.json();
    return body.messages && body.messages[0];
};

test("full pipeline against real Mailpit: accept -> publish -> worker -> SMTP send -> ACCEPTED (never DELIVERED), recipient ACCEPTED, attempt.provider=SMTP, provider_message_id populated, visible in Mailpit", { skip }, async () => {
    const provider = await createProvider();
    await createSender(SCOPE, provider.id);
    const { message, recipientEmail } = await createRawEmail({ subject: "Phase 4 integration test", html: "<p>Real SMTP send via Mailpit</p>" });
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    const row = await emailRow(message.id);
    assert.equal(row.status, "ACCEPTED");
    assert.notEqual(row.status, "DELIVERED"); // acceptance != delivery, never claimed
    assert.equal(row.provider, "SMTP");
    assert.ok(row.provider_message_id, "provider_message_id must be populated");

    const attempts = await attemptsFor(message.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].result, "SUCCESS");
    assert.equal(attempts[0].provider, "SMTP");
    assert.equal(attempts[0].provider_config_id, provider.id);

    const recipients = await recipientsFor(message.id);
    assert.equal(recipients[0].status, "ACCEPTED");

    const mailpitMessage = await mailpitMessageFor(recipientEmail);
    assert.ok(mailpitMessage, "message must actually be visible in Mailpit");
    assert.equal(mailpitMessage.Subject, "Phase 4 integration test");
});

test("TEMPLATE content_mode is never faked into a send: PERMANENT_FAILURE -> FAILED_TERMINAL + DLQ, Mailpit receives nothing", { skip }, async () => {
    const provider = await createProvider();
    await createSender(SCOPE, provider.id);
    const before = await fetch(`${MAILPIT_UI_URL}/api/v1/messages`).then((r) => r.json());

    const { message, recipientEmail } = await db.withTransaction(async (client) => {
        const m = await repositories.emails.insert(client, {
            tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
            eventCode: "test.event", templateCode: "some_template", providerConfigId: null, senderIdentityId: null,
            classification: "STANDARD", priority: "transactional", queueName: "email-transactional",
            contentMode: "TEMPLATE", subject: null, renderedHtml: null, renderedText: null, templateData: { x: 1 }, replyTo: null,
            status: "QUEUED", idempotencyKey: key("idem"), requestId: "itest", metadata: {},
        });
        const recipientEmail = `tmpl-${emailSafeKey("r")}@example.com`;
        await repositories.recipients.insertMany(client, { emailId: m.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, recipients: [{ type: "TO", email: recipientEmail, normalized: recipientEmail, name: null }] });
        await repositories.statusTransitions.append(client, { emailId: m.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, fromStatus: null, toStatus: "QUEUED", reason: "accepted", actorType: "SERVICE", userId: null, requestId: "itest" });
        await repositories.outbox.insertPending(client, { emailId: m.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, queueName: m.queue_name, jobName: JOB_NAMES.SEND_EMAIL, jobId: buildJobId.email(m.id), payload: { email_id: m.id } });
        return { message: m, recipientEmail };
    });

    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    const row = await emailRow(message.id);
    assert.equal(row.status, "FAILED_TERMINAL");
    const attempts = await attemptsFor(message.id);
    assert.equal(attempts[0].error_code, "INVALID_TEMPLATE");
    assert.equal((await dlqFor(message.id)).length, 1);

    const mailpitMessage = await mailpitMessageFor(recipientEmail);
    assert.equal(mailpitMessage, undefined);
    const after = await fetch(`${MAILPIT_UI_URL}/api/v1/messages`).then((r) => r.json());
    assert.equal(after.messages_count, before.messages_count);
});

test("a temporary SMTP failure (bad port) classifies RETRYABLE and schedules a retry, never terminal on the first attempt", { skip }, async () => {
    // Port 2525 is on the default SMTP destination-policy port allowlist
    // (see smtpDestinationPolicy.js) but nothing listens on it in this dev
    // environment (only Mailpit's 1025 is exposed) -- a guaranteed
    // ECONNREFUSED without tripping the port policy itself.
    const provider = await createProvider(SCOPE, { display_name: "Bad Port", config: { port: 2525, connectionTimeoutMs: 500, greetingTimeoutMs: 500, socketTimeoutMs: 500 } });
    await createSender(SCOPE, provider.id);
    const { message } = await createRawEmail();
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor(), waitMs: 2000 });

    const row = await emailRow(message.id);
    assert.equal(row.status, "RETRY_WAIT");
    const attempts = await attemptsFor(message.id);
    assert.equal(attempts[0].result, "RETRYABLE_FAILURE");
    assert.equal(attempts[0].error_class, "RETRYABLE");
});

test("a disabled (inactive) explicit provider_config_id is a PERMANENT configuration failure -> FAILED_TERMINAL + DLQ", { skip }, async () => {
    const provider = await createProvider(SCOPE, { display_name: "To Disable" });
    await createSender(SCOPE, provider.id);
    await providerConfigService().update({ id: provider.id, scope: scopeCtx(SCOPE), body: { active: false } });
    const { message } = await createRawEmail({ providerConfigId: provider.id });
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    const row = await emailRow(message.id);
    assert.equal(row.status, "FAILED_TERMINAL");
    assert.equal((await dlqFor(message.id)).length, 1);
});

test("a disabled (inactive) explicit sender_identity_id is a PERMANENT configuration failure -> FAILED_TERMINAL + DLQ", { skip }, async () => {
    const provider = await createProvider(SCOPE, { display_name: "For Disabled Sender" });
    const sender = await createSender(SCOPE, provider.id);
    await senderIdentityService().update({ id: sender.id, scope: scopeCtx(SCOPE), body: { active: false } });
    const { message } = await createRawEmail({ providerConfigId: provider.id, senderIdentityId: sender.id });
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    const row = await emailRow(message.id);
    assert.equal(row.status, "FAILED_TERMINAL");
    assert.equal((await dlqFor(message.id)).length, 1);
});

test("cross-tenant provider_config_id on the email is rejected at execution time, never resolved against another tenant's credentials", { skip }, async () => {
    const otherTenantProvider = await createProvider(OTHER_SCOPE, { display_name: "Belongs to another tenant" });
    const { message } = await createRawEmail({ scope: SCOPE, providerConfigId: otherTenantProvider.id });
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    const row = await emailRow(message.id);
    assert.equal(row.status, "FAILED_TERMINAL");
    const attempts = await attemptsFor(message.id);
    assert.equal(attempts[0].error_class, "PERMANENT");
});

test("provider selection determinism: explicit id wins over default, default wins over priority fallback", { skip }, async () => {
    const priorityProvider = await createProvider(SCOPE, { display_name: "Priority", priority: 10, is_default: false });
    const defaultProvider = await createProvider(SCOPE, { display_name: "Default", priority: 50, is_default: true });
    await createSender(SCOPE, priorityProvider.id);
    await createSender(SCOPE, defaultProvider.id);

    // No explicit id -> default wins even though priorityProvider has a lower priority number.
    const { message: m1 } = await createRawEmail();
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });
    const attempts1 = await attemptsFor(m1.id);
    assert.equal(attempts1[0].provider_config_id, defaultProvider.id);

    // Explicit id wins over the default.
    const { message: m2 } = await createRawEmail({ providerConfigId: priorityProvider.id });
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });
    const attempts2 = await attemptsFor(m2.id);
    assert.equal(attempts2[0].provider_config_id, priorityProvider.id);
});

// ---------------------------------------------------------------------------
// Reconciliation: stale PROCESSING (Cases A/B) and Phase 3 backlog recovery,
// against the real database.
// ---------------------------------------------------------------------------

// email_messages has a BEFORE UPDATE trigger that always refreshes
// updated_at to the real now() (migration 001/002), so staleness cannot be
// simulated by backdating the column directly -- instead these tests use a
// tiny EMAIL_PROCESSING_STALE_MS and simply wait for real time to pass.
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("reconciliation Case A: stale PROCESSING with no submission marker is safely retried (never resent to the provider)", { skip }, async () => {
    const provider = await createProvider();
    await createSender(SCOPE, provider.id);
    const { message } = await createRawEmail({ providerConfigId: provider.id });
    await db.withTransaction(async (client) => {
        const claimed = await repositories.emails.claimForProcessingInScope(client, { id: message.id, ...SCOPE });
        await repositories.deliveryAttempts.insertStarted(client, { emailId: message.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, attemptNo: claimed.attempt_count, workerId: "crashed-worker" });
    });
    const reconciliationEnv = { ...env, EMAIL_PROCESSING_STALE_MS: 300 };
    await wait(600);

    const deliveryAttemptService = createDeliveryAttemptService({ env: reconciliationEnv, logger, db, repositories });
    const reconciliation = createReconciliationService({ env: reconciliationEnv, logger, db, repositories, deliveryAttemptService });
    await reconciliation.tick();

    const row = await emailRow(message.id);
    assert.equal(row.status, "RETRY_WAIT");
    const attempts = await attemptsFor(message.id);
    assert.equal(attempts[0].result, "RETRYABLE_FAILURE");
    assert.equal(attempts[0].error_code, "RECONCILIATION_STALE_NO_SUBMISSION");
});

test("reconciliation Case B: stale PROCESSING WITH a submission marker becomes DELIVERY_UNKNOWN, no auto-resend, no DLQ", { skip }, async () => {
    const provider = await createProvider();
    await createSender(SCOPE, provider.id);
    const { message } = await createRawEmail({ providerConfigId: provider.id });
    await db.withTransaction(async (client) => {
        const claimed = await repositories.emails.claimForProcessingInScope(client, { id: message.id, ...SCOPE });
        await repositories.deliveryAttempts.insertStarted(client, { emailId: message.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, attemptNo: claimed.attempt_count, workerId: "crashed-worker" });
        await repositories.emails.markSubmissionStartedInScope(client, { id: message.id, ...SCOPE });
    });
    const reconciliationEnv = { ...env, EMAIL_PROCESSING_STALE_MS: 300 };
    await wait(600);

    const deliveryAttemptService = createDeliveryAttemptService({ env: reconciliationEnv, logger, db, repositories });
    const reconciliation = createReconciliationService({ env: reconciliationEnv, logger, db, repositories, deliveryAttemptService });
    await reconciliation.tick();

    const row = await emailRow(message.id);
    assert.equal(row.status, "DELIVERY_UNKNOWN");
    assert.equal((await dlqFor(message.id)).length, 0);
});

test("reconciliation Case C: fresh PROCESSING (within the staleness window) is left completely untouched", { skip }, async () => {
    const provider = await createProvider();
    await createSender(SCOPE, provider.id);
    const { message } = await createRawEmail({ providerConfigId: provider.id });
    await db.withTransaction(async (client) => {
        const claimed = await repositories.emails.claimForProcessingInScope(client, { id: message.id, ...SCOPE });
        await repositories.deliveryAttempts.insertStarted(client, { emailId: message.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, attemptNo: claimed.attempt_count, workerId: "still-running-worker" });
    });
    // No backdating -- this row is fresh.

    const reconciliationEnv = { ...env, EMAIL_PROCESSING_STALE_MS: 300000 };
    const deliveryAttemptService = createDeliveryAttemptService({ env: reconciliationEnv, logger, db, repositories });
    const reconciliation = createReconciliationService({ env: reconciliationEnv, logger, db, repositories, deliveryAttemptService });
    await reconciliation.tick();

    const row = await emailRow(message.id);
    assert.equal(row.status, "PROCESSING");
});

test("reconciliation Case D: an already-terminal email is a safe no-op even if it happened to be scanned", { skip }, async () => {
    const provider = await createProvider();
    await createSender(SCOPE, provider.id);
    const { message } = await createRawEmail({ providerConfigId: provider.id });
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });
    const before = await emailRow(message.id);
    assert.equal(before.status, "ACCEPTED"); // resolved normally by a live worker

    const reconciliationEnv = { ...env, EMAIL_PROCESSING_STALE_MS: 1 };
    const deliveryAttemptService = createDeliveryAttemptService({ env: reconciliationEnv, logger, db, repositories });
    const reconciliation = createReconciliationService({ env: reconciliationEnv, logger, db, repositories, deliveryAttemptService });
    await reconciliation.tick(); // ACCEPTED is not PROCESSING, so findStaleProcessing never selects it

    const after = await emailRow(message.id);
    assert.equal(after.status, "ACCEPTED");
});

test("Phase 3 provider-disabled backlog recovery: an orphaned QUEUED message with a PUBLISHED-but-consumed outbox row is requeued under a fresh job id and actually delivered once reconciled", { skip }, async () => {
    const provider = await createProvider();
    await createSender(SCOPE, provider.id);
    const { message, recipientEmail } = await createRawEmail({ providerConfigId: provider.id });

    // Simulate the Phase 3 "no provider" skip: outbox row PUBLISHED, but the
    // message was never claimed (attempt_count stays 0, status stays QUEUED).
    await db.query("UPDATE email_outbox SET status = 'PUBLISHED', published_at = now() WHERE email_id = $1", [message.id]);
    // findProviderDisabledBacklog only requires email_messages.updated_at to
    // predate the staleness window (unlike the PROCESSING case, QUEUED rows
    // are not otherwise mutated, so a small stale window plus a short real
    // wait is enough -- no backdating needed).
    const reconciliationEnv = { ...env, EMAIL_PROCESSING_STALE_MS: 300 };
    await wait(600);

    const deliveryAttemptService = createDeliveryAttemptService({ env: reconciliationEnv, logger, db, repositories });
    const reconciliation = createReconciliationService({ env: reconciliationEnv, logger, db, repositories, deliveryAttemptService });
    const result = await reconciliation.tickBacklog();
    assert.equal(result.actions[0].action, "backlog_requeued");

    const newOutboxRow = (await db.query("SELECT * FROM email_outbox WHERE email_id = $1 AND status = 'PENDING'", [message.id])).rows[0];
    assert.ok(newOutboxRow);
    assert.notEqual(newOutboxRow.job_id, buildJobId.email(message.id));

    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    const row = await emailRow(message.id);
    assert.equal(row.status, "ACCEPTED");
    const mailpitMessage = await mailpitMessageFor(recipientEmail);
    assert.ok(mailpitMessage, "backlog-recovered message must actually reach Mailpit");
});
