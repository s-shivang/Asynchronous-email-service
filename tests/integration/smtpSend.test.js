// Full pipeline against REAL PostgreSQL, REAL Redis/BullMQ, REAL worker
// role internals, and REAL Mailpit using centralized env-configured SMTP.
// INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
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
const { createReconciliationService } = require("../../src/services/reconciliation.service");
const { createSmtpEmailExecutor } = require("../../src/execution/smtpEmailExecutor");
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
const emailSafeKey = (label) => key(label).replace(/:/g, "-");
const SCOPE = { tenantId: "910", organizationId: "911" };

const TABLES = ["email_status_transitions", "email_idempotency_keys", "email_dlq_entries", "email_outbox", "email_delivery_attempts", "email_recipients", "email_messages"];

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

const createRawEmail = async ({ scope = SCOPE, subject = "Hello", html = "<p>hi</p>", text = "hi", recipientEmail = `to-${emailSafeKey("r")}@example.com`, priority = "transactional" } = {}) =>
    db.withTransaction(async (client) => {
        const message = await repositories.emails.insert(client, {
            tenantId: scope.tenantId, organizationId: scope.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
            eventCode: "test.event", templateCode: undefined,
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
const realSmtpExecutor = (envOverride = env) => createSmtpEmailExecutor({ env: envOverride, logger, db });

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
    const { message, recipientEmail } = await createRawEmail({ subject: "Portfolio SMTP integration test", html: "<p>Real SMTP send via Mailpit</p>" });
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    const row = await emailRow(message.id);
    assert.equal(row.status, "ACCEPTED");
    assert.notEqual(row.status, "DELIVERED");
    assert.equal(row.provider, "SMTP");
    assert.ok(row.provider_message_id, "provider_message_id must be populated");

    const attempts = await attemptsFor(message.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].result, "SUCCESS");
    assert.equal(attempts[0].provider, "SMTP");

    const recipients = await recipientsFor(message.id);
    assert.equal(recipients[0].status, "ACCEPTED");

    const mailpitMessage = await mailpitMessageFor(recipientEmail);
    assert.ok(mailpitMessage, "message must actually be visible in Mailpit");
    assert.equal(mailpitMessage.Subject, "Portfolio SMTP integration test");
    assert.equal(mailpitMessage.From.Address, env.SMTP_FROM_EMAIL);
});

test("TEMPLATE row missing its rendered snapshot fails cleanly: PERMANENT_FAILURE -> FAILED_TERMINAL + DLQ, Mailpit receives nothing", { skip }, async () => {
    const before = await fetch(`${MAILPIT_UI_URL}/api/v1/messages`).then((r) => r.json());

    const { message, recipientEmail } = await db.withTransaction(async (client) => {
        const m = await repositories.emails.insert(client, {
            tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
            eventCode: "test.event", templateCode: "some_template",
            classification: "STANDARD", priority: "transactional", queueName: "email-transactional",
            contentMode: "TEMPLATE", subject: null, renderedHtml: null, renderedText: null, templateData: { x: 1 }, replyTo: null,
            status: "QUEUED", idempotencyKey: key("idem"), requestId: "itest", metadata: {},
        });
        const r = `tmpl-${emailSafeKey("r")}@example.com`;
        await repositories.recipients.insertMany(client, { emailId: m.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, recipients: [{ type: "TO", email: r, normalized: r, name: null }] });
        await repositories.statusTransitions.append(client, { emailId: m.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, fromStatus: null, toStatus: "QUEUED", reason: "accepted", actorType: "SERVICE", userId: null, requestId: "itest" });
        await repositories.outbox.insertPending(client, { emailId: m.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, queueName: m.queue_name, jobName: JOB_NAMES.SEND_EMAIL, jobId: buildJobId.email(m.id), payload: { email_id: m.id } });
        return { message: m, recipientEmail: r };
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

test("a temporary SMTP failure (unreachable port) classifies RETRYABLE and schedules a retry, never terminal on first attempt", { skip }, async () => {
    const badPortEnv = { ...env, SMTP_PORT: 2525, SMTP_CONNECTION_TIMEOUT_MS: 500, SMTP_GREETING_TIMEOUT_MS: 500, SMTP_SOCKET_TIMEOUT_MS: 500 };
    const { message } = await createRawEmail();
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor(badPortEnv), waitMs: 2000 });

    const row = await emailRow(message.id);
    assert.equal(row.status, "RETRY_WAIT");
    const attempts = await attemptsFor(message.id);
    assert.equal(attempts[0].result, "RETRYABLE_FAILURE");
    assert.equal(attempts[0].error_class, "RETRYABLE");
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("reconciliation Case A: stale PROCESSING with no submission marker is safely retried (never resent to SMTP)", { skip }, async () => {
    const { message } = await createRawEmail();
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
    const { message } = await createRawEmail();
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

test("reconciliation Case C: fresh PROCESSING (within staleness window) is left untouched", { skip }, async () => {
    const { message } = await createRawEmail();
    await db.withTransaction(async (client) => {
        const claimed = await repositories.emails.claimForProcessingInScope(client, { id: message.id, ...SCOPE });
        await repositories.deliveryAttempts.insertStarted(client, { emailId: message.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, attemptNo: claimed.attempt_count, workerId: "still-running-worker" });
    });

    const reconciliationEnv = { ...env, EMAIL_PROCESSING_STALE_MS: 300000 };
    const deliveryAttemptService = createDeliveryAttemptService({ env: reconciliationEnv, logger, db, repositories });
    const reconciliation = createReconciliationService({ env: reconciliationEnv, logger, db, repositories, deliveryAttemptService });
    await reconciliation.tick();

    const row = await emailRow(message.id);
    assert.equal(row.status, "PROCESSING");
});

test("reconciliation Case D: an already-terminal email is a safe no-op", { skip }, async () => {
    const { message } = await createRawEmail();
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });
    const before = await emailRow(message.id);
    assert.equal(before.status, "ACCEPTED");

    const reconciliationEnv = { ...env, EMAIL_PROCESSING_STALE_MS: 1 };
    const deliveryAttemptService = createDeliveryAttemptService({ env: reconciliationEnv, logger, db, repositories });
    const reconciliation = createReconciliationService({ env: reconciliationEnv, logger, db, repositories, deliveryAttemptService });
    await reconciliation.tick();

    const after = await emailRow(message.id);
    assert.equal(after.status, "ACCEPTED");
});

test("stale QUEUED backlog recovery: an orphaned QUEUED message with PUBLISHED outbox row is requeued and delivered once reconciled", { skip }, async () => {
    const { message, recipientEmail } = await createRawEmail();
    await db.query("UPDATE email_outbox SET status = 'PUBLISHED', published_at = now() WHERE email_id = $1", [message.id]);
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
