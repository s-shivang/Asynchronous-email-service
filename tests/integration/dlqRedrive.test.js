// Phase 6 DLQ redrive against real PostgreSQL, real Redis/BullMQ, the real
// worker role internals, and real Mailpit. Proves: a real permanent
// failure creates FAILED_TERMINAL + DLQ OPEN, a redrive after fixing the
// problem creates a PENDING outbox row (never a direct Queue.add), the
// existing publisher/worker deliver it for real, the DLQ becomes RESOLVED,
// and no duplicate email reaches Mailpit. Also covers every redrive
// rejection path against the real HTTP surface.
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
const { createProviderConfigService } = require("../../src/services/providerConfig.service");
const { createSenderIdentityService } = require("../../src/services/senderIdentity.service");
const { createSmtpEmailExecutor } = require("../../src/execution/smtpEmailExecutor");
const { createProviderRegistry } = require("../../src/providers/provider.registry");
const { createTransportCache } = require("../../src/providers/smtp/smtp.transportFactory");
const { createShutdownController } = require("../../src/utils/gracefulShutdown");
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

const TABLES = ["email_sender_identities", "email_provider_configs", "email_dlq_entries", "email_status_transitions", "email_idempotency_keys", "email_outbox", "email_delivery_attempts", "email_recipients", "email_messages"];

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

const providerConfigService = () => createProviderConfigService({ env, logger, db, repositories, providerRegistry: createProviderRegistry({ transportCache: createTransportCache() }), transportCache: createTransportCache() });
const senderIdentityService = () => createSenderIdentityService({ logger, db, repositories });
const scopeCtx = () => ({ tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SYSTEM" });

const createProvider = async (overrides = {}) =>
    providerConfigService().create({ scope: scopeCtx(), body: { provider_code: "smtp", display_name: "Mailpit", config: { host: "127.0.0.1", port: 1025, secure: false, ...overrides.config }, priority: 100, active: true, is_default: true, ...overrides } });
const createSender = async (providerConfigId) => senderIdentityService().create({ scope: scopeCtx(), body: { provider_config_id: providerConfigId, display_name: "Sender", email_address: `sender-${emailSafeKey("s")}@example.com`, is_default: true } });

const createRawEmail = async ({ providerConfigId = null, recipientEmail = `to-${emailSafeKey("r")}@example.com` } = {}) =>
    db.withTransaction(async (client) => {
        const message = await repositories.emails.insert(client, {
            tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
            eventCode: "test.event", templateCode: undefined, providerConfigId, senderIdentityId: null,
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
const realSmtpExecutor = () => createSmtpEmailExecutor({ env, logger, db, providerRegistry: createProviderRegistry({ transportCache: createTransportCache() }) });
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
    const provider = await createProvider();
    const sender = await createSender(provider.id);
    const { message, recipientEmail } = await createRawEmail({ providerConfigId: provider.id });

    // Deliberately produce a permanent failure: archive the sender so
    // resolution fails with INVALID_PROVIDER_CONFIG -- a real, honest
    // PERMANENT_FAILURE path (not a synthetic DB write).
    const bffScope = scopeCtx();
    await senderIdentityService().update({ id: sender.id, scope: bffScope, body: { active: false } });

    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    let row = await emailRow(message.id);
    assert.equal(row.status, "FAILED_TERMINAL");
    let dlqEntries = await dlqFor(message.id);
    assert.equal(dlqEntries.length, 1);
    assert.equal(dlqEntries[0].status, "OPEN");
    assert.equal((await mailpitMessagesFor(recipientEmail)).length, 0);

    // Fix the problem: reactivate the sender.
    await senderIdentityService().update({ id: sender.id, scope: bffScope, body: { active: true } });

    // Redrive via the real HTTP surface.
    const redrive = await post(`/internal/dlq/${dlqEntries[0].id}/redrive`, H());
    assert.equal(redrive.status, 200);
    assert.equal(redrive.json.data.dlq.status, "REDRIVEN");
    assert.equal(redrive.json.data.email.status, "RETRY_WAIT");

    const newOutboxRow = (await db.query("SELECT * FROM email_outbox WHERE email_id = $1 AND status = 'PENDING'", [message.id])).rows[0];
    assert.ok(newOutboxRow, "redrive must create a new PENDING outbox row (never a direct Queue.add)");

    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    row = await emailRow(message.id);
    assert.equal(row.status, "ACCEPTED");
    assert.notEqual(row.status, "DELIVERED");

    const mailpitMessages = await mailpitMessagesFor(recipientEmail);
    assert.equal(mailpitMessages.length, 1, "no duplicate send -- exactly one copy reached Mailpit");

    dlqEntries = await dlqFor(message.id);
    assert.equal(dlqEntries[0].status, "RESOLVED");
    assert.ok(dlqEntries[0].resolved_at);

    // Old attempt history is preserved, not erased.
    const attempts = (await db.query("SELECT * FROM email_delivery_attempts WHERE email_id = $1 ORDER BY attempt_no", [message.id])).rows;
    assert.ok(attempts.length >= 2);
    assert.equal(attempts[0].result, "PERMANENT_FAILURE");
    assert.equal(attempts[attempts.length - 1].result, "SUCCESS");
});

test("a second concurrent redrive attempt on the same DLQ entry is rejected (no duplicate outbox row)", { skip }, async () => {
    const provider = await createProvider();
    const sender = await createSender(provider.id);
    const { message } = await createRawEmail({ providerConfigId: provider.id });
    await senderIdentityService().update({ id: sender.id, scope: scopeCtx(), body: { active: false } });
    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });
    const dlqEntries = await dlqFor(message.id);

    // Fix the problem so both concurrent calls are otherwise eligible --
    // the point of this test is the concurrency guard, not eligibility.
    await senderIdentityService().update({ id: sender.id, scope: scopeCtx(), body: { active: true } });

    const [first, second] = await Promise.all([post(`/internal/dlq/${dlqEntries[0].id}/redrive`, H()), post(`/internal/dlq/${dlqEntries[0].id}/redrive`, H())]);
    const statuses = [first.status, second.status].sort();
    assert.deepEqual(statuses, [200, 409]);

    const outboxRows = (await db.query("SELECT * FROM email_outbox WHERE email_id = $1 AND status = 'PENDING'", [message.id])).rows;
    assert.equal(outboxRows.length, 1);
});

test("redrive rejects: wrong tenant (404), cancelled message, already-accepted message, DELIVERY_UNKNOWN, inactive provider, inactive sender, TEMPLATE mode, max redrives exceeded", { skip }, async () => {
    const provider = await createProvider();
    await createSender(provider.id);

    // wrong tenant
    {
        const { message } = await createRawEmail({ providerConfigId: provider.id });
        await db.query("UPDATE email_messages SET status = 'FAILED_TERMINAL' WHERE id = $1", [message.id]);
        const dlqEntry = await db.withTransaction((client) => repositories.dlq.create(client, { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, emailId: message.id, sourceQueue: "email-transactional", terminalReason: "x", errorClass: "PERMANENT", errorCode: "X", errorMessage: "x", attemptCount: 1, actorType: "SYSTEM" }));
        const res = await post(`/internal/dlq/${dlqEntry.id}/redrive`, { ...H(), "X-Tenant-Id": "999999", "X-Organization-Id": "999999" });
        assert.equal(res.status, 404);
    }

    const makeTerminalDlq = async (statusOverride) => {
        const { message } = await createRawEmail({ providerConfigId: provider.id });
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

    // inactive provider
    {
        const disabledProvider = await createProvider({ display_name: "Disabled" });
        await createSender(disabledProvider.id);
        await providerConfigService().update({ id: disabledProvider.id, scope: scopeCtx(), body: { active: false } });
        const { message } = await createRawEmail({ providerConfigId: disabledProvider.id });
        await db.query("UPDATE email_messages SET status = 'FAILED_TERMINAL' WHERE id = $1", [message.id]);
        const dlqEntry = await db.withTransaction((client) => repositories.dlq.create(client, { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, emailId: message.id, sourceQueue: "email-transactional", terminalReason: "x", errorClass: "PERMANENT", errorCode: "X", errorMessage: "x", attemptCount: 1, actorType: "SYSTEM" }));
        const res = await post(`/internal/dlq/${dlqEntry.id}/redrive`, H());
        assert.equal(res.status, 422);
    }

    // inactive sender
    {
        const p2 = await createProvider({ display_name: "For Disabled Sender" });
        const sender = await createSender(p2.id);
        await senderIdentityService().update({ id: sender.id, scope: scopeCtx(), body: { active: false } });
        const { message } = await createRawEmail({ providerConfigId: p2.id });
        await db.query("UPDATE email_messages SET status = 'FAILED_TERMINAL' WHERE id = $1", [message.id]);
        const dlqEntry = await db.withTransaction((client) => repositories.dlq.create(client, { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, emailId: message.id, sourceQueue: "email-transactional", terminalReason: "x", errorClass: "PERMANENT", errorCode: "X", errorMessage: "x", attemptCount: 1, actorType: "SYSTEM" }));
        const res = await post(`/internal/dlq/${dlqEntry.id}/redrive`, H());
        assert.equal(res.status, 422);
    }

    // TEMPLATE mode
    {
        const { message } = await db.withTransaction(async (client) => {
            const m = await repositories.emails.insert(client, {
                tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
                eventCode: "test.event", templateCode: "some_template", providerConfigId: provider.id, senderIdentityId: null,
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
        const { message } = await createRawEmail({ providerConfigId: provider.id });
        await db.query("UPDATE email_messages SET status = 'FAILED_TERMINAL' WHERE id = $1", [message.id]);
        const dlqEntry = await db.withTransaction((client) =>
            repositories.dlq.create(client, { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, emailId: message.id, sourceQueue: "email-transactional", terminalReason: "x", errorClass: "PERMANENT", errorCode: "X", errorMessage: "x", attemptCount: 1, actorType: "SYSTEM" })
        );
        await db.query("UPDATE email_dlq_entries SET redrive_count = $2 WHERE id = $1", [dlqEntry.id, env.EMAIL_DLQ_MAX_REDRIVES]);
        const res = await post(`/internal/dlq/${dlqEntry.id}/redrive`, H());
        assert.equal(res.status, 422);
    }
});
