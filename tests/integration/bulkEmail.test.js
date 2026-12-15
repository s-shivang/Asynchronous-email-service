// Workstream 5 end-to-end: real email-api role (the new /internal/bulk-jobs
// admin surface), real PostgreSQL, real template/provider/sender services,
// the real bulkChunkWorkerService (calling the SAME emailAcceptance.service.js
// every single-send goes through), a real outbox publish, and a real BullMQ
// worker sending through real Mailpit -- proving a bulk recipient becomes an
// ORDINARY email, with suppression, idempotency, and delivery all shared
// with single-send, never a bulk-only shortcut.
// INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const { createRedisConnection } = require("../../src/queue/connection");
const { createQueueRegistry } = require("../../src/queue/queueFactory");
const { createWorker } = require("../../src/queue/workerFactory");
const { createShutdownController } = require("../../src/utils/gracefulShutdown");
const { getRole } = require("../../src/roles");
const { createRepositories } = require("../../src/repositories");
const { createTemplateService } = require("../../src/services/template.service");
const { createProviderConfigService } = require("../../src/services/providerConfig.service");
const { createSenderIdentityService } = require("../../src/services/senderIdentity.service");
const { createSuppressionService } = require("../../src/services/suppression.service");
const { createOutboxPublisherService } = require("../../src/services/outboxPublisher.service");
const { createBulkChunkWorkerService } = require("../../src/services/bulkChunkWorker.service");
const { createBulkChunkDispatcherService } = require("../../src/services/bulkChunkDispatcher.service");
const { createEmailWorkerService } = require("../../src/services/emailWorker.service");
const { createDeliveryAttemptService } = require("../../src/services/deliveryAttempt.service");
const { createSmtpEmailExecutor } = require("../../src/execution/smtpEmailExecutor");
const { createProviderRegistry } = require("../../src/providers/provider.registry");
const { createTransportCache } = require("../../src/providers/smtp/smtp.transportFactory");
const { QUEUE_NAMES } = require("../../src/config/queues");
const { testEnvSource, VALID_TOKEN } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";
const MAILPIT_UI_URL = process.env.MAILPIT_UI_URL || "http://127.0.0.1:8025";

const TABLES = [
    "email_bulk_recipients",
    "email_bulk_chunks",
    "email_bulk_jobs",
    "email_suppressions",
    "email_sender_identities",
    "email_provider_configs",
    "email_status_transitions",
    "email_idempotency_keys",
    "email_outbox",
    "email_delivery_attempts",
    "email_recipients",
    "email_messages",
    "email_template_versions",
    "email_templates",
];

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

const SCOPE = { tenantId: "9101", organizationId: "9201" };
const H = (overrides = {}) => ({ Authorization: `Bearer ${VALID_TOKEN}`, "Content-Type": "application/json", "X-Tenant-Id": SCOPE.tenantId, "X-Organization-Id": SCOPE.organizationId, ...overrides });
const internalScope = { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SYSTEM" };

let keySeq = 0;
const key = (label) => `bulk-itest-${label}-${Date.now()}-${(keySeq += 1)}`;
const emailSafeKey = (label) => key(label).replace(/[^a-z0-9-]/gi, "-");

const post = async (path, body) => {
    const res = await fetch(`${url}${path}`, { method: "POST", headers: H(), body: JSON.stringify(body ?? {}) });
    return { status: res.status, json: await res.json() };
};
const get = async (path) => {
    const res = await fetch(`${url}${path}`, { headers: H() });
    return { status: res.status, json: await res.json() };
};

test.before(async () => {
    if (!enabled) return;
    env = loadEnv({
        source: testEnvSource({
            DATABASE_URL: process.env.DATABASE_URL,
            REDIS_URL: process.env.REDIS_URL,
            PORT: "0",
            REDIS_KEY_PREFIX: "triostack:email:itest-bulk",
            EMAIL_BULK_CHUNK_SIZE: "2",
            STARTUP_DEPENDENCY_TIMEOUT_MS: "5000",
        }),
        loadDotenv: false,
    });
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    redis = createRedisConnection({ env, logger, name: "itest-bulk" });
    await redis.connect();
    const staleKeys = await redis.client.keys(`${env.REDIS_KEY_PREFIX}:*`);
    if (staleKeys.length) await redis.client.del(...staleKeys);
    queues = createQueueRegistry({ env, logger, connection: redis });
    await queues.init();
    await fetch(`${MAILPIT_UI_URL}/api/v1/messages`, { method: "DELETE" });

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

const templateService = () => createTemplateService({ env, logger, db, repositories });
const providerConfigService = () => createProviderConfigService({ env, logger, db, repositories, providerRegistry: createProviderRegistry({ transportCache: createTransportCache() }), transportCache: createTransportCache() });
const senderIdentityService = () => createSenderIdentityService({ logger, db, repositories });
const suppressionService = () => createSuppressionService({ env, logger, db, repositories });

const mailpitConfig = { host: "127.0.0.1", port: 1025, secure: false };

/** A real, published TEMPLATE-mode template -- bulk is TEMPLATE-only. */
const createPublishedTemplate = async () => {
    const code = `bulk_${Date.now()}_${(keySeq += 1)}`.slice(0, 90);
    const created = await templateService().create({ scope: internalScope, body: { scope_type: "TENANT", template_code: code, name: "Bulk Test Template" } });
    await templateService().updateVersion({
        id: created.template.id,
        versionId: created.draft_version.id,
        scope: internalScope,
        body: {
            subject_template: "Hello {{customer.name}}",
            designer_schema: { version: 1, blocks: [{ id: "t1", type: "text", props: { text: "Hi {{customer.name}}", align: "left" } }] },
            variable_schema: { type: "object", required: ["customer.name"], properties: { "customer.name": { type: "string" } } },
        },
    });
    await templateService().publish({ id: created.template.id, scope: internalScope });
    return code;
};

const createProviderAndSender = async () => {
    const provider = await providerConfigService().create({ scope: internalScope, body: { provider_code: "smtp", display_name: "Mailpit", priority: 100, active: true, is_default: true, config: mailpitConfig } });
    const sender = await senderIdentityService().create({ scope: internalScope, body: { provider_config_id: provider.id, display_name: "No Reply", email_address: `noreply-${emailSafeKey("s")}@example.com`, active: true, is_default: true } });
    return { provider, sender };
};

const publishPendingOutbox = async () => createOutboxPublisherService({ env, logger, db, queues, publisherId: `itest-bulk:${key("pub")}` }).tick();

/** Runs the real bulk chunk worker directly (no live BullMQ consumption needed for the chunk job itself -- see this file's own note on why). */
const runChunkWorkerOn = async (chunkId) => createBulkChunkWorkerService({ env, logger, db, repositories }).processJob({ data: { chunkId, bulkJobId: null } });

/** Real, live BullMQ worker on the bulk queue, consuming `send-email` jobs the outbox publisher just published -- mirrors smtpSend.test.js's own runWorkerOnce helper. */
const runBulkSendWorkerOnce = async (waitMs = 1500) => {
    const executor = createSmtpEmailExecutor({ env, logger, db, repositories, providerRegistry: createProviderRegistry({ transportCache: createTransportCache() }) });
    const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db, repositories });
    const emailWorkerService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService, workerId: `itest-bulk:${key("w")}`, resolveExecutor: () => executor });
    const connection = createRedisConnection({ env, logger, name: `itest-bulk-worker:${key("c")}` });
    await connection.connect();
    const handle = createWorker({ env, logger, connection, queueName: QUEUE_NAMES.BULK, processor: (job) => emailWorkerService.processJob(job), concurrency: 10 });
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

test("full bulk pipeline: create -> upload (2 batches) -> finalize (chunked at size 2) -> chunk worker accepts each recipient -> real SMTP send -> counts are accurate", { skip }, async () => {
    const templateCode = await createPublishedTemplate();
    const { provider, sender } = await createProviderAndSender();

    const created = await post("/internal/bulk-jobs", { display_name: "Spring Promo", template_code: templateCode, sender_identity_id: sender.id, provider_config_id: provider.id });
    assert.equal(created.status, 201);
    assert.equal(created.json.data.status, "DRAFT");
    const jobId = created.json.data.id;

    const recipientEmails = [1, 2, 3].map(() => `to-${emailSafeKey("r")}@example.com`);
    const uploaded = await post(`/internal/bulk-jobs/${jobId}/recipients`, { recipients: recipientEmails.map((email) => ({ email, data: { customer: { name: "Friend" } } })) });
    assert.equal(uploaded.status, 200);
    assert.equal(uploaded.json.data.counts.total, 3);

    const finalized = await post(`/internal/bulk-jobs/${jobId}/finalize`, {});
    assert.equal(finalized.status, 200);
    assert.equal(finalized.json.data.status, "QUEUED");

    const chunks = await repositories.bulkChunks.listByJobInScope(db, { bulkJobId: jobId });
    // chunk_size=2 (env override above), 3 recipients -> 2 chunks (2 + 1).
    assert.equal(chunks.length, 2);

    for (const chunk of chunks) {
        const result = await runChunkWorkerOn(chunk.id);
        assert.equal(result.failed, 0);
        assert.equal(result.suppressed, 0);
    }

    await publishPendingOutbox();
    await runBulkSendWorkerOnce();

    const job = await get(`/internal/bulk-jobs/${jobId}`);
    assert.equal(job.json.data.status, "COMPLETED");
    assert.equal(job.json.data.counts.total, 3);
    assert.equal(job.json.data.counts.accepted, 3);
    assert.equal(job.json.data.counts.suppressed, 0);
    assert.equal(job.json.data.counts.failed, 0);

    for (const recipientEmail of recipientEmails) {
        const mailpitMessage = await mailpitMessageFor(recipientEmail);
        assert.ok(mailpitMessage, `${recipientEmail} must actually be visible in Mailpit`);
    }

    const bulkRecipients = (await db.query("SELECT * FROM email_bulk_recipients WHERE bulk_job_id = $1 ORDER BY seq", [jobId])).rows;
    assert.equal(bulkRecipients.length, 3);
    for (const row of bulkRecipients) {
        assert.equal(row.status, "ACCEPTED");
        assert.ok(row.email_id, "each bulk recipient must be linked to a real email_messages row");
    }
    const emailRows = (await db.query("SELECT DISTINCT classification, priority FROM email_messages WHERE id = ANY($1::bigint[])", [bulkRecipients.map((r) => r.email_id)])).rows;
    assert.equal(emailRows.length, 1);
    assert.equal(emailRows[0].classification, "BULK");
    assert.equal(emailRows[0].priority, "bulk");
});

test("a suppressed recipient is never sent -- normal suppression engine applies uniformly to bulk", { skip }, async () => {
    const templateCode = await createPublishedTemplate();
    const { provider, sender } = await createProviderAndSender();
    const suppressedEmail = `to-${emailSafeKey("suppressed")}@example.com`;
    await suppressionService().suppressIfNotActive(db, { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, email: suppressedEmail, reason: "MANUAL", source: "itest", actorType: "SYSTEM" });

    const created = await post("/internal/bulk-jobs", { display_name: "Suppression Test", template_code: templateCode, sender_identity_id: sender.id, provider_config_id: provider.id });
    const jobId = created.json.data.id;
    await post(`/internal/bulk-jobs/${jobId}/recipients`, { recipients: [{ email: suppressedEmail, data: { customer: { name: "X" } } }] });
    await post(`/internal/bulk-jobs/${jobId}/finalize`, {});

    const chunks = await repositories.bulkChunks.listByJobInScope(db, { bulkJobId: jobId });
    const result = await runChunkWorkerOn(chunks[0].id);
    assert.equal(result.suppressed, 1);
    assert.equal(result.accepted, 0);

    const job = await get(`/internal/bulk-jobs/${jobId}`);
    assert.equal(job.json.data.status, "COMPLETED");
    assert.equal(job.json.data.counts.suppressed, 1);
    assert.equal(job.json.data.counts.accepted, 0);

    const mailpitMessage = await mailpitMessageFor(suppressedEmail);
    assert.equal(mailpitMessage, undefined, "a suppressed recipient must never actually be sent to");
});

test("cancellation stops future unsent work with truthful counts, never recalling already-accepted recipients", { skip }, async () => {
    const templateCode = await createPublishedTemplate();
    const { provider, sender } = await createProviderAndSender();

    const created = await post("/internal/bulk-jobs", { display_name: "Cancel Test", template_code: templateCode, sender_identity_id: sender.id, provider_config_id: provider.id });
    const jobId = created.json.data.id;
    const recipientEmails = [1, 2, 3, 4].map(() => `to-${emailSafeKey("c")}@example.com`);
    await post(`/internal/bulk-jobs/${jobId}/recipients`, { recipients: recipientEmails.map((email) => ({ email, data: { customer: { name: "Y" } } })) });
    await post(`/internal/bulk-jobs/${jobId}/finalize`, {});

    // chunk_size=2 -> chunks [0,1] and [2,3]. Process only the FIRST chunk
    // (as if the second was still sitting QUEUED, undispatched) before cancelling.
    const chunks = await repositories.bulkChunks.listByJobInScope(db, { bulkJobId: jobId });
    await runChunkWorkerOn(chunks[0].id);

    const cancelled = await post(`/internal/bulk-jobs/${jobId}/cancel`, {});
    assert.equal(cancelled.status, 200);

    const job = await get(`/internal/bulk-jobs/${jobId}`);
    assert.equal(job.json.data.status, "CANCELLED");
    // Truthful counts: 2 already submitted (chunk 0), 2 cancelled before
    // submission (chunk 1, never dispatched) -- never a single flattened
    // "cancelled" outcome as though nothing was sent.
    assert.equal(job.json.data.counts.accepted, 2);
    assert.equal(job.json.data.counts.cancelled, 2);
    assert.equal(job.json.data.counts.total, 4);

    // The second chunk's recipients were already resolved to CANCELLED by
    // cancel() itself (never dispatched -- still QUEUED). Running its
    // worker anyway (e.g. a stale/duplicate BullMQ delivery) must be a safe
    // no-op, never a re-acceptance of an already-cancelled recipient.
    const secondChunkResult = await runChunkWorkerOn(chunks[1].id);
    assert.equal(secondChunkResult.accepted, 0);
    assert.equal(secondChunkResult.cancelled, 0);
});

test("GET /internal/bulk-jobs returns the same { items, pagination } envelope as every other admin list in this service", { skip }, async () => {
    const templateCode = await createPublishedTemplate();
    for (let i = 0; i < 3; i += 1) {
        await post("/internal/bulk-jobs", { display_name: `List Test ${i}`, template_code: templateCode });
    }

    const firstPage = await get("/internal/bulk-jobs?limit=2&page=1");
    assert.equal(firstPage.status, 200);
    assert.equal(firstPage.json.data.items.length, 2);
    assert.equal(firstPage.json.data.pagination.page, 1);
    assert.equal(firstPage.json.data.pagination.limit, 2);
    assert.ok(firstPage.json.data.pagination.total >= 3);
    assert.ok(firstPage.json.data.pagination.total_pages >= 2);

    const secondPage = await get("/internal/bulk-jobs?limit=2&page=2");
    assert.equal(secondPage.status, 200);
    assert.ok(secondPage.json.data.items.length >= 1);
    // Newest-first, no overlap between pages.
    const firstPageIds = new Set(firstPage.json.data.items.map((j) => j.id));
    for (const job of secondPage.json.data.items) assert.ok(!firstPageIds.has(job.id));
});
