// Phase 14 (attachments, Workstream 1). Exercises the real acceptance
// transaction, real Postgres persistence, the real worker/SMTP pipeline
// against real Mailpit, and the real HTTP admin surface -- with a FAKE
// document/storage service (no real one exists yet; see
// documentStorage.interface.js) standing in for "the trusted internal
// storage/document contract".
// INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("stream");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const { createRedisConnection } = require("../../src/queue/connection");
const { createQueueRegistry } = require("../../src/queue/queueFactory");
const { createWorker } = require("../../src/queue/workerFactory");
const { QUEUE_NAMES, buildJobId, JOB_NAMES } = require("../../src/config/queues");
const { createRepositories } = require("../../src/repositories");
const { createApp } = require("../../src/app");
const { createReadinessService } = require("../../src/services/readiness.service");
const { createEmailServices } = require("../../src/services");
const { createEmailAcceptanceService } = require("../../src/services/emailAcceptance.service");
const { buildSendEmailSchema } = require("../../src/validators/emailRequest");
const { createAttachmentResolutionService } = require("../../src/services/attachmentResolution.service");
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
const { startServer } = require("../support/app");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";
const MAILPIT_UI_URL = process.env.MAILPIT_UI_URL || "http://127.0.0.1:8025";

const env = enabled
    ? loadEnv({ source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, REDIS_KEY_PREFIX: "triostack:email:itest-attachments", STARTUP_DEPENDENCY_TIMEOUT_MS: "5000" }), loadDotenv: false })
    : null;

const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });
const repositories = createRepositories();
const SCOPE = { tenantId: "950", organizationId: "951" };
const TABLES = ["email_attachments", "email_sender_identities", "email_provider_configs", "email_status_transitions", "email_idempotency_keys", "email_outbox", "email_delivery_attempts", "email_recipients", "email_messages"];

let db;
let redis;
let queues;
let keySeq = 0;
const key = (label) => `itest-attach:${label}:${Date.now()}:${(keySeq += 1)}`;
const emailSafeKey = (label) => key(label).replace(/:/g, "-");

test.before(async () => {
    if (!enabled) return;
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    redis = createRedisConnection({ env, logger, name: "itest-attachments" });
    await redis.connect();
    const staleKeys = await redis.client.keys(`${env.REDIS_KEY_PREFIX}:*`);
    if (staleKeys.length) await redis.client.del(...staleKeys);
    queues = createQueueRegistry({ env, logger, connection: redis });
    await queues.init();
});
test.after(async () => {
    if (!enabled) return;
    await queues.closeAll();
    await redis.close();
    await db.close();
});

// A fake "trusted internal document/storage contract" -- documents are
// registered here by the test, keyed by storage_object_id, and served the
// same way a real implementation of documentStorage.interface.js would.
const createFakeDocumentStorage = (docs) => ({
    resolve: async ({ storageObjectId, tenantId, organizationId }) => {
        const doc = docs.get(storageObjectId);
        if (!doc) return null;
        return { storageProvider: "internal-documents", tenantId: doc.tenantId, organizationId: doc.organizationId, filename: doc.filename, contentType: doc.contentType, sizeBytes: doc.content.length, checksumSha256: doc.checksumSha256 || null, storageKey: `objects/${storageObjectId}` };
    },
    fetchContent: async ({ storageObjectId }) => Readable.from([docs.get(storageObjectId).content]),
});

const scopeCtx = (scope) => ({ tenantId: scope.tenantId, organizationId: scope.organizationId, userId: null, actorType: "SERVICE", authType: null, caller: "bff", idempotencyKey: null, requestId: "itest" });

const buildAcceptanceService = (docs, envOverrides = {}) => {
    const effectiveEnv = { ...env, ...envOverrides };
    const documentStorage = createFakeDocumentStorage(docs);
    return createEmailAcceptanceService({ env: effectiveEnv, logger, db, repositories, attachmentResolutionService: createAttachmentResolutionService({ env: effectiveEnv, logger, documentStorage }) });
};

// Plain wire-format body, exactly what a real HTTP JSON request sends.
const wireBody = (overrides = {}) => ({
    recipients: [{ type: "to", email: "customer@example.com" }],
    subject: "Hello with attachment",
    html: "<p>see attached</p>",
    priority: "transactional",
    ...overrides,
});

// Goes through the REAL zod schema (buildSendEmailSchema) so defaults
// (classification, priority) and the attachment schema's own validation
// apply exactly as they would over HTTP -- calling the service directly
// must never skip what validateBody() would otherwise have done.
const rawBody = (overrides = {}) => buildSendEmailSchema(env).parse(wireBody(overrides));

test("a valid attachment is resolved, snapshotted, and persisted atomically with the email", { skip }, async () => {
    const docs = new Map([["doc_1", { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, filename: "../evil/invoice.pdf", contentType: "application/pdf", content: Buffer.from("pdf-bytes"), checksumSha256: "a".repeat(64) }]]);
    const acceptance = buildAcceptanceService(docs);
    const outcome = await acceptance.accept({ scope: { ...scopeCtx(SCOPE), idempotencyKey: key("ok") }, body: rawBody({ attachments: [{ storage_object_id: "doc_1", disposition: "ATTACHMENT" }] }), requestId: "itest" });

    const rows = (await db.query("SELECT * FROM email_attachments WHERE email_id = $1", [outcome.emailId])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].storage_object_id, "doc_1");
    assert.equal(rows[0].original_filename, "invoice.pdf"); // path-stripped, never the raw traversal string
    assert.equal(rows[0].content_type, "application/pdf");
    assert.equal(Number(rows[0].size_bytes), Buffer.from("pdf-bytes").length);
    assert.equal(rows[0].disposition, "ATTACHMENT");
    assert.equal(rows[0].checksum_sha256, "a".repeat(64));
});

test("cross-tenant ownership mismatch rejects the whole request; nothing is persisted", { skip }, async () => {
    const docs = new Map([["doc_other_tenant", { tenantId: "999999", organizationId: "888888", filename: "x.pdf", contentType: "application/pdf", content: Buffer.from("x") }]]);
    const acceptance = buildAcceptanceService(docs);
    const k = key("cross-tenant");
    await assert.rejects(acceptance.accept({ scope: { ...scopeCtx(SCOPE), idempotencyKey: k }, body: rawBody({ attachments: [{ storage_object_id: "doc_other_tenant", disposition: "ATTACHMENT" }] }), requestId: "itest" }), (error) => {
        assert.equal(error.code, "UNPROCESSABLE");
        return true;
    });
    assert.equal(Number((await db.query("SELECT count(*)::int n FROM email_messages WHERE idempotency_key = $1", [k])).rows[0].n), 0);
});

test("a disallowed content type rejects the request; nothing is persisted", { skip }, async () => {
    const docs = new Map([["doc_exe", { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, filename: "malware.exe", contentType: "application/x-msdownload", content: Buffer.from("MZ") }]]);
    const acceptance = buildAcceptanceService(docs);
    const k = key("bad-type");
    await assert.rejects(acceptance.accept({ scope: { ...scopeCtx(SCOPE), idempotencyKey: k }, body: rawBody({ attachments: [{ storage_object_id: "doc_exe", disposition: "ATTACHMENT" }] }), requestId: "itest" }));
    assert.equal(Number((await db.query("SELECT count(*)::int n FROM email_messages WHERE idempotency_key = $1", [k])).rows[0].n), 0);
});

test("an individual attachment over EMAIL_MAX_ATTACHMENT_BYTES rejects the request", { skip }, async () => {
    const docs = new Map([["doc_big", { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, filename: "big.pdf", contentType: "application/pdf", content: Buffer.alloc(2048) }]]);
    const acceptance = buildAcceptanceService(docs, { EMAIL_MAX_ATTACHMENT_BYTES: 1024 });
    const k = key("too-big");
    await assert.rejects(acceptance.accept({ scope: { ...scopeCtx(SCOPE), idempotencyKey: k }, body: rawBody({ attachments: [{ storage_object_id: "doc_big", disposition: "ATTACHMENT" }] }), requestId: "itest" }), /maximum size/);
});

test("total attachment size over EMAIL_MAX_TOTAL_ATTACHMENT_BYTES rejects the request even when each file is individually within limits", { skip }, async () => {
    const docs = new Map([
        ["doc_a", { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, filename: "a.pdf", contentType: "application/pdf", content: Buffer.alloc(800) }],
        ["doc_b", { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, filename: "b.pdf", contentType: "application/pdf", content: Buffer.alloc(800) }],
    ]);
    const acceptance = buildAcceptanceService(docs, { EMAIL_MAX_ATTACHMENT_BYTES: 1000, EMAIL_MAX_TOTAL_ATTACHMENT_BYTES: 1500 });
    const k = key("total-too-big");
    await assert.rejects(
        acceptance.accept({
            scope: { ...scopeCtx(SCOPE), idempotencyKey: k },
            body: rawBody({
                attachments: [
                    { storage_object_id: "doc_a", disposition: "ATTACHMENT" },
                    { storage_object_id: "doc_b", disposition: "ATTACHMENT" },
                ],
            }),
            requestId: "itest",
        }),
        /total attachment size/
    );
});

test("full pipeline: an attachment survives acceptance -> outbox -> worker -> real SMTP send and actually arrives in Mailpit with its content intact", { skip }, async () => {
    const attachmentContent = Buffer.from("%PDF-1.4 fake pdf content for the integration test");
    const docs = new Map([["doc_pipeline", { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, filename: "statement.pdf", contentType: "application/pdf", content: attachmentContent }]]);
    const acceptance = buildAcceptanceService(docs);

    const providerConfigService = createProviderConfigService({ env, logger, db, repositories, providerRegistry: createProviderRegistry({ transportCache: createTransportCache() }), transportCache: createTransportCache() });
    const senderIdentityService = createSenderIdentityService({ logger, db, repositories });
    const provider = await providerConfigService.create({ scope: scopeCtx(SCOPE), body: { provider_code: "smtp", display_name: "Attachment Mailpit", config: { host: "127.0.0.1", port: 1025, secure: false } } });
    await senderIdentityService.create({ scope: scopeCtx(SCOPE), body: { provider_config_id: provider.id, display_name: "No Reply", email_address: `noreply-${emailSafeKey("s")}@example.com`, active: true, is_default: true } });

    const recipientEmail = `attach-${emailSafeKey("r")}@example.com`;
    const outcome = await acceptance.accept({ scope: { ...scopeCtx(SCOPE), idempotencyKey: key("pipeline") }, body: rawBody({ recipients: [{ type: "to", email: recipientEmail }], attachments: [{ storage_object_id: "doc_pipeline", disposition: "ATTACHMENT" }] }), requestId: "itest" });

    await createOutboxPublisherService({ env, logger, db, queues, publisherId: `itest:${key("pub")}` }).tick();

    const executor = createSmtpEmailExecutor({ env, logger, db, providerRegistry: createProviderRegistry({ transportCache: createTransportCache() }), documentStorage: createFakeDocumentStorage(docs) });
    const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db, repositories });
    const emailWorkerService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService, workerId: `itest-attach:${key("w")}`, resolveExecutor: () => executor });
    const connection = createRedisConnection({ env, logger, name: `itest-attach-worker:${key("c")}` });
    await connection.connect();
    const handle = createWorker({ env, logger, connection, queueName: QUEUE_NAMES.TRANSACTIONAL, processor: (job) => emailWorkerService.processJob(job), concurrency: 5 });
    handle.start();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await handle.close();
    await connection.close();

    const row = (await db.query("SELECT status FROM email_messages WHERE id = $1", [outcome.emailId])).rows[0];
    assert.equal(row.status, "ACCEPTED");

    const searchRes = await fetch(`${MAILPIT_UI_URL}/api/v1/search?query=${encodeURIComponent(`to:${recipientEmail}`)}`);
    const searchBody = await searchRes.json();
    const summary = searchBody.messages && searchBody.messages[0];
    assert.ok(summary, "message must be visible in Mailpit");

    const fullRes = await fetch(`${MAILPIT_UI_URL}/api/v1/message/${summary.ID}`);
    const full = await fullRes.json();
    assert.equal(full.Attachments.length, 1);
    assert.equal(full.Attachments[0].FileName, "statement.pdf");

    const partRes = await fetch(`${MAILPIT_UI_URL}/api/v1/message/${summary.ID}/part/${full.Attachments[0].PartID}`);
    const partBytes = Buffer.from(await partRes.arrayBuffer());
    assert.equal(partBytes.toString(), attachmentContent.toString());
});

test("HTTP: when EMAIL_DOCUMENT_STORAGE_BASE_URL is unset (real-world default), submitting an attachment fails clearly rather than being silently accepted", { skip }, async () => {
    const roleEnv = loadEnv({ source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, PORT: "0", REDIS_KEY_PREFIX: `triostack:email:itest-attach-disabled:${Date.now()}` }), loadDotenv: false });
    const shutdown = createShutdownController({ logger, timeoutMs: 10000, exit: () => {} });
    const api = await getRole("email-api").start({ env: roleEnv, logger, shutdown });
    const url = `http://127.0.0.1:${api.server.address().port}`;
    try {
        const res = await fetch(`${url}/internal/emails`, {
            method: "POST",
            headers: { Authorization: `Bearer ${VALID_TOKEN}`, "X-Tenant-Id": "960", "X-Organization-Id": "961", "Idempotency-Key": key("disabled-storage"), "Content-Type": "application/json" },
            body: JSON.stringify(wireBody({ attachments: [{ storage_object_id: "doc_anything", disposition: "ATTACHMENT" }] })),
        });
        assert.equal(res.status, 422);
        const body = await res.json();
        assert.equal(body.success, false);
    } finally {
        await shutdown.shutdown("test");
    }
});

test("retention-awareness: GET /internal/attachments/:id/status reflects active references while the email is non-terminal, and stops once it is cancelled", { skip }, async () => {
    const docs = new Map([["doc_retention", { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, filename: "r.pdf", contentType: "application/pdf", content: Buffer.from("r") }]]);
    const emailServices = createEmailServices({ env, logger, db, repositories });
    emailServices.acceptance = buildAcceptanceService(docs);
    const readiness = createReadinessService({ logger, timeoutMs: 200, checks: { database: async () => true } });
    const app = createApp({ env, logger, readiness, services: emailServices });
    const server = await startServer(app);
    const H = { Authorization: `Bearer ${VALID_TOKEN}`, "X-Tenant-Id": SCOPE.tenantId, "X-Organization-Id": SCOPE.organizationId, "Content-Type": "application/json" };

    try {
        const created = await fetch(`${server.url}/internal/emails`, { method: "POST", headers: { ...H, "Idempotency-Key": key("retention") }, body: JSON.stringify(wireBody({ attachments: [{ storage_object_id: "doc_retention", disposition: "ATTACHMENT" }] })) });
        const emailId = (await created.json()).data.email_id;

        const statusBeforeRes = await fetch(`${server.url}/internal/attachments/doc_retention/status`, { headers: H });
        const statusBefore = await statusBeforeRes.json();
        assert.equal(statusBefore.data.referenced, true);
        assert.equal(statusBefore.data.active, true);
        assert.ok(statusBefore.data.references.some((r) => r.email_id === emailId && r.active === true));

        await fetch(`${server.url}/internal/emails/${emailId}/cancel`, { method: "POST", headers: H, body: JSON.stringify({}) });

        const statusAfterRes = await fetch(`${server.url}/internal/attachments/doc_retention/status`, { headers: H });
        const statusAfter = await statusAfterRes.json();
        assert.equal(statusAfter.data.active, false, "a CANCELLED (terminal) email must no longer count as an active reference");
    } finally {
        await server.close();
    }
});
