// DLQ redrive against real PostgreSQL, real Redis/BullMQ, real worker internals,
// and real Mailpit. Covers RAW and TEMPLATE redrives (with frozen snapshot),
// concurrent duplicate redrive guard, and rejection paths.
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
const { createEmailAcceptanceService } = require("../../src/services/emailAcceptance.service");
const { createTemplateService } = require("../../src/services/template.service");
const { createSmtpEmailExecutor } = require("../../src/execution/smtpEmailExecutor");
const { createShutdownController } = require("../../src/utils/gracefulShutdown");
const { parseEmailAddress } = require("../../src/utils/emailAddress");
const { getRole } = require("../../src/roles");
const { testEnvSource, VALID_TOKEN } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";
const MAILPIT_UI_URL = process.env.MAILPIT_UI_URL || "http://127.0.0.1:8025";

const env = enabled
    ? loadEnv({
          source: testEnvSource({
              DATABASE_URL: process.env.DATABASE_URL,
              REDIS_URL: process.env.REDIS_URL,
              REDIS_KEY_PREFIX: "triostack:email:itest-redrive",
              EMAIL_DLQ_MAX_REDRIVES: "2",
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
let api;
let shutdown;
let url;
let keySeq = 0;
const key = (label) => `itest-redrive:${label}:${Date.now()}:${(keySeq += 1)}`;
const emailSafeKey = (label) => key(label).replace(/:/g, "-");
const SCOPE = { tenantId: "930", organizationId: "931" };

const TABLES = ["email_dlq_entries", "email_status_transitions", "email_idempotency_keys", "email_outbox", "email_delivery_attempts", "email_recipients", "email_messages", "email_templates"];

const H = (overrides = {}) => ({ Authorization: `Bearer ${VALID_TOKEN}`, "X-Tenant-Id": SCOPE.tenantId, "X-Organization-Id": SCOPE.organizationId, "Content-Type": "application/json", ...overrides });
const post = async (path, headers) => {
    const res = await fetch(`${url}${path}`, { method: "POST", headers });
    return { status: res.status, json: await res.json() };
};

test.before(async () => {
    if (!enabled) return;
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    redis = createRedisConnection({ env, logger, name: "itest-redrive" });
    await redis.connect();
    const staleKeys = await redis.client.keys(`${env.REDIS_KEY_PREFIX}:*`);
    if (staleKeys.length) await redis.client.del(...staleKeys);
    queues = createQueueRegistry({ env, logger, connection: redis });
    await queues.init();
    shutdown = createShutdownController({ logger, timeoutMs: 10000, exit: () => {} });
    api = await getRole("email-api").start({ env, logger, shutdown });
    url = `http://127.0.0.1:${api.server.address().port}`;
    await fetch(`${MAILPIT_UI_URL}/api/v1/messages`, { method: "DELETE" });
});

test.after(async () => {
    if (!enabled) return;
    await shutdown.shutdown("test");
    await queues.closeAll();
    await redis.close();
    await db.close();
});

const createRawEmail = async ({ recipientEmail = `to-${emailSafeKey("r")}@example.com` } = {}) =>
    db.withTransaction(async (client) => {
        const message = await repositories.emails.insert(client, {
            tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
            eventCode: "test.event", templateCode: undefined,
            classification: "STANDARD", priority: "transactional", queueName: "email-transactional",
            contentMode: "RAW", subject: "Redrive test", renderedHtml: "<p>redrive</p>", renderedText: "redrive", templateData: null, replyTo: null,
            status: "QUEUED", idempotencyKey: key("idem"), requestId: "itest", metadata: {},
        });
        await repositories.recipients.insertMany(client, { emailId: message.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, recipients: [{ type: "TO", email: recipientEmail, normalized: recipientEmail.toLowerCase(), name: null }] });
        await repositories.statusTransitions.append(client, { emailId: message.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, fromStatus: null, toStatus: "QUEUED", reason: "accepted", actorType: "SERVICE", userId: null, requestId: "itest" });
        const outbox = await repositories.outbox.insertPending(client, { emailId: message.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, queueName: message.queue_name, jobName: JOB_NAMES.SEND_EMAIL, jobId: buildJobId.email(message.id), payload: { email_id: message.id } });
        return { message, outbox, recipientEmail };
    });

const publishPending = async () => createOutboxPublisherService({ env, logger, db, queues, publisherId: `itest:${key("pub")}` }).tick();
const realSmtpExecutor = (envOverride = env) => createSmtpEmailExecutor({ env: envOverride, logger, db });
const runWorkerOnce = async ({ executor, waitMs = 1200 }) => {
    const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db, repositories });
    const emailWorkerService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService, workerId: `itest-redrive:${key("w")}`, resolveExecutor: () => executor });
    const connection = createRedisConnection({ env, logger, name: `runWorkerOnce:${key("c")}` });
    await connection.connect();
    const handle = createWorker({ env, logger, connection, queueName: QUEUE_NAMES.TRANSACTIONAL, processor: (job) => emailWorkerService.processJob(job), concurrency: 5 });
    handle.start();
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    await handle.close();
    await connection.close();
};
const emailRow = async (id) => (await db.query("SELECT * FROM email_messages WHERE id = $1", [id])).rows[0];
const dlqFor = async (emailId) => (await db.query("SELECT * FROM email_dlq_entries WHERE email_id = $1", [emailId])).rows;
const mailpitMessagesFor = async (recipientEmail) => (await (await fetch(`${MAILPIT_UI_URL}/api/v1/search?query=${encodeURIComponent(`to:${recipientEmail}`)}`)).json()).messages || [];

test("full real redrive flow: permanent failure -> FAILED_TERMINAL + DLQ OPEN -> redrive -> PENDING outbox -> publisher -> worker -> ACCEPTED -> Mailpit gets exactly one message -> DLQ RESOLVED", { skip }, async () => {
    const { message, recipientEmail } = await createRawEmail();

    // Cause a real PERMANENT_FAILURE using a worker config that disallows raw callers, then re-enable.
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor({ ...env, EMAIL_RAW_SEND_CALLERS: [] }) });

    let row = await emailRow(message.id);
    assert.equal(row.status, "FAILED_TERMINAL");
    let dlqEntries = await dlqFor(message.id);
    assert.equal(dlqEntries.length, 1);
    assert.equal(dlqEntries[0].status, "OPEN");
    assert.equal((await mailpitMessagesFor(recipientEmail)).length, 0);

    const redrive = await post(`/internal/dlq/${dlqEntries[0].id}/redrive`, H());
    assert.equal(redrive.status, 200);
    assert.equal(redrive.json.data.dlq.status, "REDRIVEN");
    assert.equal(redrive.json.data.email.status, "RETRY_WAIT");

    const newOutboxRow = (await db.query("SELECT * FROM email_outbox WHERE email_id = $1 AND status = 'PENDING'", [message.id])).rows[0];
    assert.ok(newOutboxRow, "redrive must create a new PENDING outbox row (never a direct Queue.add)");

    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor(env) });

    row = await emailRow(message.id);
    assert.equal(row.status, "ACCEPTED");
    assert.notEqual(row.status, "DELIVERED");

    const mailpitMessages = await mailpitMessagesFor(recipientEmail);
    assert.equal(mailpitMessages.length, 1, "no duplicate send -- exactly one copy reached Mailpit");

    dlqEntries = await dlqFor(message.id);
    assert.equal(dlqEntries[0].status, "RESOLVED");
    assert.ok(dlqEntries[0].resolved_at);

    const attempts = (await db.query("SELECT * FROM email_delivery_attempts WHERE email_id = $1 ORDER BY attempt_no", [message.id])).rows;
    assert.ok(attempts.length >= 2);
    assert.equal(attempts[0].result, "PERMANENT_FAILURE");
    assert.equal(attempts[attempts.length - 1].result, "SUCCESS");
});

test("TEMPLATE-mode redrive sends the frozen acceptance-time snapshot even after template update/delete", { skip }, async () => {
    const templateService = createTemplateService({ env, logger, db, repositories });
    const acceptance = createEmailAcceptanceService({ env, logger, db, repositories });
    const code = `redrive_tpl_${Date.now()}`;
    const tpl = await templateService.create({
        scope: { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SYSTEM" },
        body: { scope_type: "TENANT", template_code: code, name: "Redrive Template", subject_template: "Snapshot {{item}}", html_template: "<p>Original {{item}}</p>" },
    });

    const recipientEmail = `tplredrive-${emailSafeKey("r")}@example.com`;
    const accepted = await acceptance.accept({
        scope: { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SERVICE", softwareId: null, authType: "tenant", caller: "bff", idempotencyKey: key("tpl") },
        body: { template_code: code, recipients: [{ type: "to", email: parseEmailAddress(recipientEmail) }], data: { item: "v1" }, priority: "transactional", classification: "STANDARD" },
        requestId: "itest-tpl-redrive",
    });

    // Fail the first attempt cleanly with a deterministic executor, then delete the template.
    await publishPending();
    await runWorkerOnce({
        executor: { execute: async () => ({ outcome: "PERMANENT_FAILURE", error: { type: "INVALID_RECIPIENT", message: "temp policy block" }, provider: "SMTP" }) },
    });
    await templateService.remove({ id: tpl.id, scope: { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SYSTEM" } });

    const dlqEntries = await dlqFor(accepted.emailId);
    const redrive = await post(`/internal/dlq/${dlqEntries[0].id}/redrive`, H());
    assert.equal(redrive.status, 200);

    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor(env) });

    const row = await emailRow(accepted.emailId);
    assert.equal(row.status, "ACCEPTED");
    const mailpitMessages = await mailpitMessagesFor(recipientEmail);
    assert.equal(mailpitMessages.length, 1);
    assert.equal(mailpitMessages[0].Subject, "Snapshot v1");
});

test("a second concurrent redrive attempt on the same DLQ entry is rejected (no duplicate outbox row)", { skip }, async () => {
    const { message } = await createRawEmail();
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor({ ...env, EMAIL_RAW_SEND_CALLERS: [] }) });
    const dlqEntries = await dlqFor(message.id);

    const [first, second] = await Promise.all([post(`/internal/dlq/${dlqEntries[0].id}/redrive`, H()), post(`/internal/dlq/${dlqEntries[0].id}/redrive`, H())]);
    const statuses = [first.status, second.status].sort();
    assert.deepEqual(statuses, [200, 409]);

    const outboxRows = (await db.query("SELECT * FROM email_outbox WHERE email_id = $1 AND status = 'PENDING'", [message.id])).rows;
    assert.equal(outboxRows.length, 1);
});

test("redrive rejects: wrong tenant (404), cancelled/accepted/DELIVERY_UNKNOWN (409), TEMPLATE missing snapshot (422), max redrives exceeded (422)", { skip }, async () => {
    // wrong tenant
    {
        const { message } = await createRawEmail();
        await db.query("UPDATE email_messages SET status = 'FAILED_TERMINAL' WHERE id = $1", [message.id]);
        const dlqEntry = await db.withTransaction((client) => repositories.dlq.create(client, { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, emailId: message.id, sourceQueue: "email-transactional", terminalReason: "x", errorClass: "PERMANENT", errorCode: "X", errorMessage: "x", attemptCount: 1, actorType: "SYSTEM" }));
        const res = await post(`/internal/dlq/${dlqEntry.id}/redrive`, { ...H(), "X-Tenant-Id": "999999", "X-Organization-Id": "999999" });
        assert.equal(res.status, 404);
    }

    const makeTerminalDlq = async (statusOverride) => {
        const { message } = await createRawEmail();
        await db.query("UPDATE email_messages SET status = 'FAILED_TERMINAL' WHERE id = $1", [message.id]);
        const dlqEntry = await db.withTransaction((client) => repositories.dlq.create(client, { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, emailId: message.id, sourceQueue: "email-transactional", terminalReason: "x", errorClass: "PERMANENT", errorCode: "X", errorMessage: "x", attemptCount: 1, actorType: "SYSTEM" }));
        if (statusOverride) await db.query("UPDATE email_messages SET status = $2 WHERE id = $1", [message.id, statusOverride]);
        return { message, dlqEntry };
    };

    for (const status of ["CANCELLED", "ACCEPTED", "DELIVERY_UNKNOWN"]) {
        const { dlqEntry } = await makeTerminalDlq(status);
        const res = await post(`/internal/dlq/${dlqEntry.id}/redrive`, H());
        assert.equal(res.status, 409, status);
    }

    // TEMPLATE mode without frozen rendered snapshot
    {
        const { message } = await db.withTransaction(async (client) => {
            const m = await repositories.emails.insert(client, {
                tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
                eventCode: "test.event", templateCode: "some_template",
                classification: "STANDARD", priority: "transactional", queueName: "email-transactional",
                contentMode: "TEMPLATE", subject: null, renderedHtml: null, renderedText: null, templateData: { x: 1 }, replyTo: null,
                status: "FAILED_TERMINAL", idempotencyKey: key("idem"), requestId: "itest", metadata: {},
            });
            return { message: m };
        });
        const dlqEntry = await db.withTransaction((client) => repositories.dlq.create(client, { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, emailId: message.id, sourceQueue: "email-transactional", terminalReason: "x", errorClass: "PERMANENT", errorCode: "X", errorMessage: "x", attemptCount: 1, actorType: "SYSTEM" }));
        const res = await post(`/internal/dlq/${dlqEntry.id}/redrive`, H());
        assert.equal(res.status, 422);
    }

    // max redrives exceeded (env override sets EMAIL_DLQ_MAX_REDRIVES=2)
    {
        const { message } = await createRawEmail();
        await db.query("UPDATE email_messages SET status = 'FAILED_TERMINAL' WHERE id = $1", [message.id]);
        const dlqEntry = await db.withTransaction((client) =>
            repositories.dlq.create(client, { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, emailId: message.id, sourceQueue: "email-transactional", terminalReason: "x", errorClass: "PERMANENT", errorCode: "X", errorMessage: "x", attemptCount: 1, actorType: "SYSTEM" })
        );
        await db.query("UPDATE email_dlq_entries SET redrive_count = $2 WHERE id = $1", [dlqEntry.id, env.EMAIL_DLQ_MAX_REDRIVES]);
        const res = await post(`/internal/dlq/${dlqEntry.id}/redrive`, H());
        assert.equal(res.status, 422);
    }
});
