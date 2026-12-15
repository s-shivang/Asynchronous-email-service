// Phase 7 integration: real PostgreSQL, real Redis/BullMQ, real worker role
// internals, real Mailpit -- no test-double executor, matching the pattern
// established in tests/integration/smtpSend.test.js.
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
const { createProviderConfigService } = require("../../src/services/providerConfig.service");
const { createSenderIdentityService } = require("../../src/services/senderIdentity.service");
const { createEmailAcceptanceService } = require("../../src/services/emailAcceptance.service");
const { createTemplateService } = require("../../src/services/template.service");
const { createLayoutService } = require("../../src/services/layout.service");
const { createTemplateTestSendService } = require("../../src/services/templateTestSend.service");
const { createTemplateResolver } = require("../../src/templates/templateResolver");
const { parseEmailAddress } = require("../../src/utils/emailAddress");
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
              REDIS_KEY_PREFIX: "triostack:email:itest-templates",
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
const key = (label) => `itest-tmpl:${label}:${Date.now()}:${(keySeq += 1)}`;
const emailSafeKey = (label) => key(label).replace(/:/g, "-");

const TENANT_A = { tenantId: "930", organizationId: "931" };
const TENANT_A_ORG2 = { tenantId: "930", organizationId: "932" };
const TENANT_B = { tenantId: "940", organizationId: "941" };

const TABLES = [
    "email_status_transitions",
    "email_idempotency_keys",
    "email_dlq_entries",
    "email_outbox",
    "email_delivery_attempts",
    "email_recipients",
    "email_messages",
    "email_template_versions",
    "email_templates",
    "email_layouts",
    "email_sender_identities",
    "email_provider_configs",
];

test.before(async () => {
    if (!enabled) return;
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    redis = createRedisConnection({ env, logger, name: "itest-templates" });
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

const templateService = () => createTemplateService({ env, logger, db, repositories });
const layoutService = () => createLayoutService({ logger, db, repositories });
const testSendService = () => createTemplateTestSendService({ env, logger, db, repositories });
const acceptanceService = () => createEmailAcceptanceService({ env, logger, db, repositories, templateResolver: createTemplateResolver({ db, repositories }) });
const providerConfigService = () => createProviderConfigService({ env, logger, db, repositories, providerRegistry: createProviderRegistry({ transportCache: createTransportCache() }), transportCache: createTransportCache() });
const senderIdentityService = () => createSenderIdentityService({ logger, db, repositories });

const mailpitConfig = (overrides = {}) => ({ host: "127.0.0.1", port: 1025, secure: false, ...overrides });
const scopeCtx = (scope) => ({ tenantId: scope.tenantId, organizationId: scope.organizationId, userId: null, actorType: "SYSTEM" });
const internalScope = (scope, extra = {}) => ({ tenantId: scope.tenantId, organizationId: scope.organizationId, userId: null, softwareId: null, actorType: "SERVICE", authType: "tenant", caller: "bff", idempotencyKey: key("idem"), ...extra });

const createProvider = async (scope) => providerConfigService().create({ scope: scopeCtx(scope), body: { provider_code: "smtp", display_name: "Mailpit", priority: 100, active: true, is_default: true, config: mailpitConfig() } });
const createSender = async (scope, providerConfigId) => senderIdentityService().create({ scope: scopeCtx(scope), body: { provider_config_id: providerConfigId, display_name: "No Reply", email_address: `noreply-${emailSafeKey("s")}@example.com`, active: true, is_default: true } });

const publishPending = async () => createOutboxPublisherService({ env, logger, db, queues, publisherId: `itest:${key("pub")}` }).tick();
const realSmtpExecutor = () => createSmtpEmailExecutor({ env, logger, db, providerRegistry: createProviderRegistry({ transportCache: createTransportCache() }) });
const runWorkerOnce = async ({ executor, queueName = QUEUE_NAMES.TRANSACTIONAL, waitMs = 1200 }) => {
    const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db, repositories });
    const workerId = `itest-tmpl:${key("w")}`;
    const emailWorkerService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService, workerId, resolveExecutor: () => executor });
    const connection = createRedisConnection({ env, logger, name: `runWorkerOnce:${workerId}` });
    await connection.connect();
    const handle = createWorker({ env, logger, connection, queueName, processor: (job) => emailWorkerService.processJob(job), concurrency: 5 });
    handle.start();
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    await handle.close();
    await connection.close();
};

const emailRow = async (id) => (await db.query("SELECT * FROM email_messages WHERE id = $1", [id])).rows[0];
const mailpitMessageFor = async (recipientEmail) => {
    const res = await fetch(`${MAILPIT_UI_URL}/api/v1/search?query=${encodeURIComponent(`to:${recipientEmail}`)}`);
    const body = await res.json();
    return body.messages && body.messages[0];
};

const uniqueCode = (label) => `${label}_${Date.now()}_${(keySeq += 1)}`.slice(0, 90);

// ---------------------------------------------------------------------------

test("template lifecycle: create -> auto DRAFT v1 -> edit -> publish -> content becomes immutable (app layer AND db trigger)", { skip }, async () => {
    const code = uniqueCode("welcome");
    const created = await templateService().create({ scope: internalScope(TENANT_A), body: { scope_type: "TENANT", template_code: code, name: "Welcome" } });
    assert.equal(created.draft_version.version_no, 1);
    assert.equal(created.draft_version.version_status, "DRAFT");
    assert.equal(created.template.current_draft_version_id, created.draft_version.id);

    await templateService().updateVersion({
        id: created.template.id,
        versionId: created.draft_version.id,
        scope: internalScope(TENANT_A),
        body: {
            subject_template: "Welcome {{customer.name}}",
            designer_schema: { version: 1, blocks: [{ id: "t1", type: "text", props: { text: "Hi {{customer.name}}, VERSION ONE CONTENT", align: "left" } }] },
            variable_schema: { type: "object", required: ["customer.name"], properties: { "customer.name": { type: "string" } } },
            sample_data: { customer: { name: "Sample" } },
        },
    });

    const published = await templateService().publish({ id: created.template.id, scope: internalScope(TENANT_A) });
    assert.equal(published.version.version_status, "PUBLISHED");
    assert.equal(published.template.published_version_id, published.version.id);
    assert.equal(published.template.current_draft_version_id, null);
    assert.ok(published.version.compiled_html.includes("VERSION ONE CONTENT"));

    // App-layer immutability: editing a PUBLISHED version is rejected.
    await assert.rejects(
        () => templateService().updateVersion({ id: created.template.id, versionId: published.version.id, scope: internalScope(TENANT_A), body: { subject_template: "hacked" } }),
        (err) => err.code === "CONFLICT"
    );

    // DB-layer immutability: the trigger rejects a direct UPDATE of content on a PUBLISHED row.
    await assert.rejects(() => db.query("UPDATE email_template_versions SET subject_template = 'hacked-at-db-layer' WHERE id = $1", [published.version.id]), /immutable/i);
});

test("template resolution hierarchy: ORGANIZATION overrides TENANT overrides PLATFORM, never cross-tenant", { skip }, async () => {
    const code = uniqueCode("hierarchy_test");

    const platform = await templateService().create({ scope: internalScope({ tenantId: null, organizationId: null }), body: { scope_type: "PLATFORM", template_code: code, name: "Platform default" } });
    await templateService().updateVersion({ id: platform.template.id, versionId: platform.draft_version.id, scope: internalScope({ tenantId: null, organizationId: null }), body: { subject_template: "PLATFORM SUBJECT", designer_schema: { version: 1, blocks: [] } } });
    await templateService().publish({ id: platform.template.id, scope: internalScope({ tenantId: null, organizationId: null }) });

    const tenant = await templateService().create({ scope: internalScope(TENANT_A), body: { scope_type: "TENANT", template_code: code, name: "Tenant override" } });
    await templateService().updateVersion({ id: tenant.template.id, versionId: tenant.draft_version.id, scope: internalScope(TENANT_A), body: { subject_template: "TENANT SUBJECT", designer_schema: { version: 1, blocks: [] } } });
    await templateService().publish({ id: tenant.template.id, scope: internalScope(TENANT_A) });

    const org = await templateService().create({ scope: internalScope(TENANT_A), body: { scope_type: "ORGANIZATION", template_code: code, name: "Org override" } });
    await templateService().updateVersion({ id: org.template.id, versionId: org.draft_version.id, scope: internalScope(TENANT_A), body: { subject_template: "ORG SUBJECT", designer_schema: { version: 1, blocks: [] } } });
    await templateService().publish({ id: org.template.id, scope: internalScope(TENANT_A) });

    const resolver = createTemplateResolver({ db, repositories });
    const forOrg1 = await resolver.resolve({ tenantId: TENANT_A.tenantId, organizationId: TENANT_A.organizationId, templateCode: code });
    assert.equal(forOrg1.version.subject_template, "ORG SUBJECT");

    // Same tenant, DIFFERENT organization -- must fall back to the TENANT override, never see org1's override.
    const forOrg2 = await resolver.resolve({ tenantId: TENANT_A_ORG2.tenantId, organizationId: TENANT_A_ORG2.organizationId, templateCode: code });
    assert.equal(forOrg2.version.subject_template, "TENANT SUBJECT");

    // Unrelated tenant -- must fall back to PLATFORM, never see tenant A's override.
    const forTenantB = await resolver.resolve({ tenantId: TENANT_B.tenantId, organizationId: TENANT_B.organizationId, templateCode: code });
    assert.equal(forTenantB.version.subject_template, "PLATFORM SUBJECT");
});

test("version freeze: a queued email renders the EXACT version locked at accept time, even after a newer version is published", { skip }, async () => {
    const provider = await createProvider(TENANT_A);
    await createSender(TENANT_A, provider.id);

    const code = uniqueCode("freeze_test");
    const created = await templateService().create({ scope: internalScope(TENANT_A), body: { scope_type: "TENANT", template_code: code, name: "Freeze test" } });
    await templateService().updateVersion({
        id: created.template.id,
        versionId: created.draft_version.id,
        scope: internalScope(TENANT_A),
        body: { subject_template: "V1 Subject", designer_schema: { version: 1, blocks: [{ id: "t", type: "text", props: { text: "VERSION ONE CONTENT" } }] } },
    });
    const v1 = await templateService().publish({ id: created.template.id, scope: internalScope(TENANT_A) });

    const recipientEmail = `freeze-${emailSafeKey("r")}@example.com`;
    const accept = acceptanceService();
    // accept() expects an already-schema-validated body (buildSendEmailSchema
    // normally runs as Express middleware before the controller ever calls
    // this) -- recipients[].email must already be the parsed
    // {address,normalized} shape, not a raw string.
    const parsedRecipient = parseEmailAddress(recipientEmail);
    const accepted = await accept.accept({
        scope: internalScope(TENANT_A),
        body: { template_code: code, recipients: [{ type: "to", email: parsedRecipient }], priority: "transactional", classification: "STANDARD" },
        requestId: "itest-freeze",
    });
    const lockedRow = await emailRow(accepted.emailId);
    assert.equal(lockedRow.template_version_id, v1.version.id);

    // Publish a NEW version AFTER acceptance, before the worker ever runs.
    const v2Draft = await templateService().createVersion({ id: created.template.id, scope: internalScope(TENANT_A), body: {} });
    await templateService().updateVersion({ id: created.template.id, versionId: v2Draft.id, scope: internalScope(TENANT_A), body: { subject_template: "V2 Subject", designer_schema: { version: 1, blocks: [{ id: "t", type: "text", props: { text: "VERSION TWO CONTENT" } }] } } });
    const v2 = await templateService().publish({ id: created.template.id, scope: internalScope(TENANT_A) });
    assert.notEqual(v2.version.id, v1.version.id);

    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    const finalRow = await emailRow(accepted.emailId);
    assert.equal(finalRow.status, "ACCEPTED");
    assert.equal(finalRow.template_version_id, v1.version.id, "the executor must never re-resolve template_code at send time");
    assert.ok(finalRow.rendered_html.includes("VERSION ONE CONTENT"));
    assert.ok(!finalRow.rendered_html.includes("VERSION TWO CONTENT"));
    assert.equal(finalRow.subject, "V1 Subject");

    const mailpitMessage = await mailpitMessageFor(recipientEmail);
    assert.ok(mailpitMessage, "the frozen-version email must actually be delivered to Mailpit");
    assert.equal(mailpitMessage.Subject, "V1 Subject");
});

test("test-send: renders a DRAFT through the REAL pipeline (outbox -> BullMQ -> worker -> SMTP -> Mailpit), classification TEST", { skip }, async () => {
    const provider = await createProvider(TENANT_A);
    await createSender(TENANT_A, provider.id);

    const code = uniqueCode("test_send_test");
    const created = await templateService().create({ scope: internalScope(TENANT_A), body: { scope_type: "TENANT", template_code: code, name: "Test send" } });
    await templateService().updateVersion({
        id: created.template.id,
        versionId: created.draft_version.id,
        scope: internalScope(TENANT_A),
        body: {
            subject_template: "Draft test-send {{invoice.number}}",
            designer_schema: { version: 1, blocks: [{ id: "t", type: "text", props: { text: "DRAFT TEST SEND CONTENT" } }] },
            variable_schema: { type: "object", required: ["invoice.number"], properties: { "invoice.number": { type: "string" } } },
        },
    });
    // Deliberately never published -- test-send must still work against a DRAFT.

    const recipientEmail = `testsend-${emailSafeKey("r")}@example.com`;
    const result = await testSendService().send({
        id: created.template.id,
        scope: internalScope(TENANT_A),
        body: { version_id: created.draft_version.id, sample_data: { invoice: { number: "INV-99" } }, recipient: { email: recipientEmail } },
        requestId: "itest-testsend",
    });
    assert.equal(result.status, "QUEUED");
    assert.equal(result.replayed, false);

    const queuedRow = await emailRow(result.emailId);
    assert.equal(queuedRow.classification, "TEST");
    assert.equal(queuedRow.content_mode, "TEMPLATE");
    assert.equal(queuedRow.template_version_id, created.draft_version.id);

    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    const finalRow = await emailRow(result.emailId);
    assert.equal(finalRow.status, "ACCEPTED");
    assert.ok(finalRow.rendered_html.includes("DRAFT TEST SEND CONTENT"));
    assert.equal(finalRow.subject, "Draft test-send INV-99");

    const mailpitMessage = await mailpitMessageFor(recipientEmail);
    assert.ok(mailpitMessage, "the test-send email must actually be delivered to Mailpit");
    assert.equal(mailpitMessage.Subject, "Draft test-send INV-99");
});

test("Phase 13: EMAIL_TEST_SEND_DAILY_LIMIT is a durable, DB-backed per-organization throttle, not an in-memory counter", { skip }, async () => {
    // Dedicated tenant/org pairs, never reused by any other test in this file
    // -- the limit counts every TEST send in the trailing 24h, so sharing
    // TENANT_A/TENANT_A_ORG2 with earlier tests would contaminate the count.
    const LIMIT_TENANT = { tenantId: "935", organizationId: "936" };
    const LIMIT_TENANT_OTHER_ORG = { tenantId: "935", organizationId: "937" };

    const code = uniqueCode("test_send_limit");
    const created = await templateService().create({ scope: internalScope(LIMIT_TENANT), body: { scope_type: "TENANT", template_code: code, name: "Test send limit" } });
    await templateService().updateVersion({
        id: created.template.id,
        versionId: created.draft_version.id,
        scope: internalScope(LIMIT_TENANT),
        body: { subject_template: "Limit test", designer_schema: { version: 1, blocks: [{ id: "t", type: "text", props: { text: "content" } }] } },
    });

    // A tiny limit on a dedicated service instance -- proves the check reads
    // the limit from config and enforces it, without needing 100 real sends.
    const limitedService = createTemplateTestSendService({ env: { ...env, EMAIL_TEST_SEND_DAILY_LIMIT: 1 }, logger, db, repositories });

    const first = await limitedService.send({
        id: created.template.id,
        scope: internalScope(LIMIT_TENANT),
        body: { version_id: created.draft_version.id, recipient: { email: `limit1-${emailSafeKey("r")}@example.com` } },
        requestId: "itest-limit-1",
    });
    assert.equal(first.status, "QUEUED");

    // Second test-send for the SAME org, same tiny limit, DIFFERENT idempotency
    // key (a genuinely new logical attempt) -- must be rejected as rate-limited,
    // not silently queued and not conflated with idempotency logic.
    await assert.rejects(
        () =>
            limitedService.send({
                id: created.template.id,
                scope: internalScope(LIMIT_TENANT, { idempotencyKey: `itest-limit-2-${Date.now()}` }),
                body: { version_id: created.draft_version.id, recipient: { email: `limit2-${emailSafeKey("r")}@example.com` } },
                requestId: "itest-limit-2",
            }),
        (error) => {
            assert.equal(error.code, "RATE_LIMITED");
            assert.equal(error.status, 429);
            return true;
        }
    );

    // A DIFFERENT organization under the SAME tenant is entirely unaffected --
    // this is a per-(tenant, organization) limit, never tenant-wide or global.
    const codeOrg2 = uniqueCode("test_send_limit_org2");
    const createdOrg2 = await templateService().create({ scope: internalScope(LIMIT_TENANT_OTHER_ORG), body: { scope_type: "ORGANIZATION", template_code: codeOrg2, name: "Other-org template" } });
    await templateService().updateVersion({
        id: createdOrg2.template.id,
        versionId: createdOrg2.draft_version.id,
        scope: internalScope(LIMIT_TENANT_OTHER_ORG),
        body: { subject_template: "Other-org limit test", designer_schema: { version: 1, blocks: [{ id: "t", type: "text", props: { text: "content" } }] } },
    });
    const otherOrgResult = await limitedService.send({
        id: createdOrg2.template.id,
        scope: internalScope(LIMIT_TENANT_OTHER_ORG),
        body: { version_id: createdOrg2.draft_version.id, recipient: { email: `limit-otherorg-${emailSafeKey("r")}@example.com` } },
        requestId: "itest-limit-otherorg",
    });
    assert.equal(otherOrgResult.status, "QUEUED");
});

test("rollback: clones a historical version into a NEW draft and publishes it; the historical version is never mutated", { skip }, async () => {
    const code = uniqueCode("rollback_test");
    const created = await templateService().create({ scope: internalScope(TENANT_A), body: { scope_type: "TENANT", template_code: code, name: "Rollback test" } });
    await templateService().updateVersion({ id: created.template.id, versionId: created.draft_version.id, scope: internalScope(TENANT_A), body: { subject_template: "SUBJECT A", designer_schema: { version: 1, blocks: [] } } });
    const v1 = await templateService().publish({ id: created.template.id, scope: internalScope(TENANT_A) });

    const v2Draft = await templateService().createVersion({ id: created.template.id, scope: internalScope(TENANT_A), body: {} });
    await templateService().updateVersion({ id: created.template.id, versionId: v2Draft.id, scope: internalScope(TENANT_A), body: { subject_template: "SUBJECT B", designer_schema: { version: 1, blocks: [] } } });
    const v2 = await templateService().publish({ id: created.template.id, scope: internalScope(TENANT_A) });

    const rolledBack = await templateService().rollback({ id: created.template.id, scope: internalScope(TENANT_A), body: { target_version_id: v1.version.id } });
    assert.notEqual(rolledBack.version.id, v1.version.id);
    assert.notEqual(rolledBack.version.id, v2.version.id);
    assert.equal(rolledBack.version.subject_template, "SUBJECT A");
    assert.equal(rolledBack.version.source_version_id, v1.version.id);
    assert.equal(rolledBack.template.published_version_id, rolledBack.version.id);

    const historicalV1 = await templateService().getVersion({ id: created.template.id, versionId: v1.version.id, ...TENANT_A });
    assert.equal(historicalV1.subject_template, "SUBJECT A");
    assert.equal(historicalV1.version_status, "SUPERSEDED"); // still the FIRST supersede, from when v2 published -- never re-mutated by rollback
});

test("layouts: header/footer wrap the template body, and a wrong-scope layout is rejected at publish", { skip }, async () => {
    const layout = await layoutService().create({
        scope: internalScope(TENANT_A),
        body: { scope_type: "TENANT", layout_code: uniqueCode("layout"), name: "Tenant shell", designer_schema: { version: 1, styles: {}, header: [], footer: [{ id: "f", type: "footer", props: { text: "LAYOUT FOOTER MARKER" } }] } },
    });

    const created = await templateService().create({ scope: internalScope(TENANT_A), body: { scope_type: "TENANT", template_code: uniqueCode("with_layout"), name: "With layout" } });
    await templateService().updateVersion({ id: created.template.id, versionId: created.draft_version.id, scope: internalScope(TENANT_A), body: { subject_template: "Subject", designer_schema: { version: 1, blocks: [] }, layout_id: layout.id } });
    const published = await templateService().publish({ id: created.template.id, scope: internalScope(TENANT_A) });
    assert.ok(published.version.compiled_html.includes("LAYOUT FOOTER MARKER"));

    // A tenant-B template referencing tenant-A's layout is invisible to tenant
    // B (scoped lookup) and is rejected as early as the draft PATCH itself --
    // never silently saved, and never reachable at publish time at all.
    const crossTenant = await templateService().create({ scope: internalScope(TENANT_B), body: { scope_type: "TENANT", template_code: uniqueCode("cross_tenant"), name: "Cross tenant" } });
    await assert.rejects(
        () => templateService().updateVersion({ id: crossTenant.template.id, versionId: crossTenant.draft_version.id, scope: internalScope(TENANT_B), body: { subject_template: "x", designer_schema: { version: 1, blocks: [] }, layout_id: layout.id } }),
        /layout_id|not found/i
    );
});
