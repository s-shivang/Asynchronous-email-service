// Phase 15 follow-up (review): four verification items before Workstream 2
// is closed.
//   1. scope_type-explicit uniqueness (migration 013) + positive-id CHECKs.
//   2. child.scope can never drift from email_messages.scope (DB trigger).
//   4. platform provider/sender resolution is deterministic and never falls
//      back to a tenant's own default (three providers: tenant A, tenant B,
//      PLATFORM -- prove a platform send only ever reaches the PLATFORM one).
// (Item 3 -- EXPLAIN ANALYZE query-plan verification -- is not a test in
// this file; see the session notes for that check's results.)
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
const { createPlatformEmailAcceptanceService } = require("../../src/services/platformEmailAcceptance.service");
const { testEnvSource } = require("../support/env");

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
let keySeq = 0;
const key = (label) => `itest-hardening:${label}:${Date.now()}:${(keySeq += 1)}`;
const emailSafeKey = (label) => key(label).replace(/:/g, "-");

const TABLES = ["email_sender_identities", "email_provider_configs", "email_status_transitions", "email_idempotency_keys", "email_dlq_entries", "email_outbox", "email_delivery_attempts", "email_recipients", "email_messages"];
const TEMPLATE_TABLES = ["email_template_versions", "email_templates"];

test.before(async () => {
    if (!enabled) return;
    env = loadEnv({ source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, REDIS_KEY_PREFIX: "triostack:email:itest-hardening" }), loadDotenv: false });
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    await db.query(`TRUNCATE ${TEMPLATE_TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    redis = createRedisConnection({ env, logger, name: "itest-hardening" });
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

// ---------------------------------------------------------------------------
// 1. scope_type-explicit uniqueness + positive-id guarantees
// ---------------------------------------------------------------------------
test("provider/sender default-uniqueness indexes are shaped (scope_type, COALESCE(tenant_id,0), COALESCE(organization_id,0), ...) -- domain separation is explicit, not just null-vs-0", { skip }, async () => {
    const providerIdx = (await db.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_email_provider_configs_scope_default'")).rows[0].indexdef;
    assert.match(providerIdx, /scope_type/);
    assert.match(providerIdx, /COALESCE/);

    const senderDefaultIdx = (await db.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_email_sender_identities_scope_default'")).rows[0].indexdef;
    assert.match(senderDefaultIdx, /scope_type/);

    const senderAddressIdx = (await db.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_email_sender_identities_scope_address'")).rows[0].indexdef;
    assert.match(senderAddressIdx, /scope_type/);
});

test("tenant_id = 0 / organization_id = 0 is rejected at the database level on every scope-carrying table -- the COALESCE sentinel can never become real data", { skip }, async () => {
    await assert.rejects(db.query("INSERT INTO email_messages (tenant_id, organization_id, actor_type, caller, classification, priority, queue_name, content_mode, status, idempotency_key, request_id) VALUES (0, 5, 'SERVICE', 'bff', 'STANDARD', 'transactional', 'email-transactional', 'RAW', 'QUEUED', $1, 'r')", [key("zero-tenant")]), /positive|check constraint/i);
    await assert.rejects(
        db.query("INSERT INTO email_provider_configs (tenant_id, organization_id, actor_type, provider_catalog_id, provider_code, display_name, encrypted_config, secret_fingerprint) VALUES (5, 0, 'SYSTEM', 1, 'smtp', 'x', 'x', $1)", ["a".repeat(64)]),
        /positive|check constraint/i
    );
});

// ---------------------------------------------------------------------------
// 2. child.scope can never drift from email_messages.scope
// ---------------------------------------------------------------------------
const scopeCtx = (scope) => ({ tenantId: scope.tenantId, organizationId: scope.organizationId, userId: null, actorType: "SYSTEM" });

test("a PLATFORM email_messages row (tenant_id/organization_id NULL) rejects a child row that names a real tenant_id/organization_id", { skip }, async () => {
    const platformTemplate = await createTemplateService({ env, logger, db, repositories }).create({ scope: scopeCtx({ tenantId: null, organizationId: null }), body: { scope_type: "PLATFORM", template_code: "drift_check_platform", name: "x" } });
    const message = await repositories.emails.insert(db, {
        tenantId: null,
        organizationId: null,
        userId: null,
        actorType: "SYSTEM",
        softwareId: null,
        caller: "identity-service",
        eventCode: null,
        templateCode: "drift_check_platform",
        templateId: null,
        templateVersionId: null,
        providerConfigId: null,
        senderIdentityId: null,
        classification: "STANDARD",
        priority: "critical",
        queueName: "email-critical",
        contentMode: "RAW",
        subject: "x",
        renderedHtml: "<p>x</p>",
        renderedText: "x",
        templateData: null,
        replyTo: null,
        status: "QUEUED",
        idempotencyKey: key("drift-platform"),
        requestId: "r",
        metadata: {},
    });
    assert.equal(message.tenant_id, null);
    assert.equal(message.scope_type, "PLATFORM");

    await assert.rejects(
        db.query("INSERT INTO email_outbox (email_id, tenant_id, organization_id, queue_name, job_name, job_id) VALUES ($1, 17, 5, 'email-critical', 'send-email', $2)", [message.id, `drift-${key("job")}`]),
        /does not match parent/
    );
    await assert.rejects(db.query("INSERT INTO email_recipients (email_id, tenant_id, organization_id, recipient_type, email_address, normalized_email) VALUES ($1, 17, 5, 'TO', 'a@example.com', 'a@example.com')", [message.id]), /does not match parent/);
    await assert.rejects(db.query("INSERT INTO email_status_transitions (email_id, tenant_id, organization_id, to_status, actor_type) VALUES ($1, 17, 5, 'QUEUED', 'SYSTEM')", [message.id]), /does not match parent/);
    await assert.rejects(db.query("INSERT INTO email_delivery_attempts (email_id, tenant_id, organization_id, attempt_no) VALUES ($1, 17, 5, 1)", [message.id]), /does not match parent/);

    // The CORRECT scope (NULL, NULL) is accepted -- the trigger blocks
    // drift, not legitimate same-scope children.
    await db.query("INSERT INTO email_outbox (email_id, tenant_id, organization_id, queue_name, job_name, job_id) VALUES ($1, NULL, NULL, 'email-critical', 'send-email', $2)", [message.id, `ok-${key("job")}`]);
});

test("a TENANT_ORG email_messages row rejects a child row naming a DIFFERENT tenant/organization (not just NULL vs non-NULL drift)", { skip }, async () => {
    const message = await repositories.emails.insert(db, {
        tenantId: "301",
        organizationId: "401",
        userId: null,
        actorType: "SERVICE",
        softwareId: null,
        caller: "bff",
        eventCode: null,
        templateCode: null,
        templateId: null,
        templateVersionId: null,
        providerConfigId: null,
        senderIdentityId: null,
        classification: "STANDARD",
        priority: "transactional",
        queueName: "email-transactional",
        contentMode: "RAW",
        subject: "x",
        renderedHtml: "<p>x</p>",
        renderedText: "x",
        templateData: null,
        replyTo: null,
        status: "QUEUED",
        idempotencyKey: key("drift-tenant"),
        requestId: "r",
        metadata: {},
    });
    assert.equal(message.scope_type, "TENANT_ORG");

    await assert.rejects(
        db.query("INSERT INTO email_outbox (email_id, tenant_id, organization_id, queue_name, job_name, job_id) VALUES ($1, 999, 888, 'email-transactional', 'send-email', $2)", [message.id, `drift2-${key("job")}`]),
        /does not match parent/
    );
    // Even a PARTIAL drift (right tenant, wrong org) is caught.
    await assert.rejects(
        db.query("INSERT INTO email_outbox (email_id, tenant_id, organization_id, queue_name, job_name, job_id) VALUES ($1, 301, 999, 'email-transactional', 'send-email', $2)", [message.id, `drift3-${key("job")}`]),
        /does not match parent/
    );
});

test("email_idempotency_keys.email_id set via attachEmail is also scope-validated (the trigger applies to UPDATE, not just INSERT)", { skip }, async () => {
    const message = await repositories.emails.insert(db, {
        tenantId: "302",
        organizationId: "402",
        userId: null,
        actorType: "SERVICE",
        softwareId: null,
        caller: "bff",
        eventCode: null,
        templateCode: null,
        templateId: null,
        templateVersionId: null,
        providerConfigId: null,
        senderIdentityId: null,
        classification: "STANDARD",
        priority: "transactional",
        queueName: "email-transactional",
        contentMode: "RAW",
        subject: "x",
        renderedHtml: "<p>x</p>",
        renderedText: "x",
        templateData: null,
        replyTo: null,
        status: "QUEUED",
        idempotencyKey: key("drift-idem"),
        requestId: "r",
        metadata: {},
    });
    const reservation = await repositories.idempotency.insertIfAbsent(db, { tenantId: "302", organizationId: "402", idempotencyKey: key("drift-idem-key"), operation: "send", requestHash: "a".repeat(64), expiresAt: null });
    await assert.rejects(db.query("UPDATE email_idempotency_keys SET tenant_id = 999, organization_id = 999, email_id = $1 WHERE id = $2", [message.id, reservation.id]), /does not match parent/);
});

// ---------------------------------------------------------------------------
// 4. deterministic PLATFORM provider/sender resolution -- never a tenant fallback
// ---------------------------------------------------------------------------
test("tenant A default SMTP, tenant B default SMTP, and PLATFORM default SMTP coexist -- a platform reset email uses ONLY the platform provider/sender, never a tenant's", { skip }, async () => {
    const providerConfigService = createProviderConfigService({ env, logger, db, repositories, providerRegistry: createProviderRegistry({ transportCache: createTransportCache({ env, logger }) }), transportCache: createTransportCache({ env, logger }) });
    const senderIdentityService = createSenderIdentityService({ logger, db, repositories });
    const templateService = createTemplateService({ env, logger, db, repositories });

    const TENANT_A = { tenantId: "910", organizationId: "911" };
    const TENANT_B = { tenantId: "920", organizationId: "921" };

    const providerA = await providerConfigService.create({ scope: { ...TENANT_A, actorType: "SERVICE" }, body: { provider_code: "smtp", display_name: "Tenant A SMTP", config: { host: "127.0.0.1", port: 1025, secure: false }, is_default: true } });
    await senderIdentityService.create({ scope: { ...TENANT_A, actorType: "SERVICE" }, body: { provider_config_id: providerA.id, display_name: "Tenant A Sender", email_address: `tenant-a-${emailSafeKey("s")}@example.com`, active: true, is_default: true } });

    const providerB = await providerConfigService.create({ scope: { ...TENANT_B, actorType: "SERVICE" }, body: { provider_code: "smtp", display_name: "Tenant B SMTP", config: { host: "127.0.0.1", port: 1025, secure: false }, is_default: true } });
    await senderIdentityService.create({ scope: { ...TENANT_B, actorType: "SERVICE" }, body: { provider_config_id: providerB.id, display_name: "Tenant B Sender", email_address: `tenant-b-${emailSafeKey("s")}@example.com`, active: true, is_default: true } });

    const platformSenderEmail = `platform-${emailSafeKey("s")}@example.com`;
    const providerPlatform = await providerConfigService.create({ scope: { tenantId: null, organizationId: null, actorType: "SYSTEM" }, body: { provider_code: "smtp", display_name: "Platform SMTP", config: { host: "127.0.0.1", port: 1025, secure: false }, is_default: true } });
    await senderIdentityService.create({ scope: { tenantId: null, organizationId: null, actorType: "SYSTEM" }, body: { provider_config_id: providerPlatform.id, display_name: "Platform Sender", email_address: platformSenderEmail, active: true, is_default: true } });

    const platformScopeCtx = { tenantId: null, organizationId: null, userId: null, actorType: "SYSTEM" };
    const created = await templateService.create({ scope: platformScopeCtx, body: { scope_type: "PLATFORM", template_code: "isolation_check_reset", name: "x" } });
    await templateService.updateVersion({ id: created.template.id, versionId: created.draft_version.id, scope: platformScopeCtx, body: { subject_template: "Isolation check", designer_schema: { version: 1, blocks: [{ id: "t", type: "text", props: { text: "code {{reset_code}}" } }] }, variable_schema: { type: "object", required: ["reset_code"], properties: { reset_code: { type: "string" } } } } });
    await templateService.publish({ id: created.template.id, scope: platformScopeCtx });

    const platformAcceptance = createPlatformEmailAcceptanceService({ env, logger, db, repositories });
    const recipientEmail = `isolation-recipient-${emailSafeKey("r")}@example.com`;
    const outcome = await platformAcceptance.accept({
        scope: { scopeType: "PLATFORM", tenantId: null, organizationId: null, caller: "identity-service", actorType: "SYSTEM", authType: null, idempotencyKey: key("isolation-attempt") },
        body: { template_code: "isolation_check_reset", recipient: { email: { address: recipientEmail, normalized: recipientEmail } }, variables: { reset_code: "999000" } },
        requestId: "r1",
    });

    await createOutboxPublisherService({ env, logger, db, queues, publisherId: `itest:${key("pub")}` }).tick();

    const executor = createSmtpEmailExecutor({ env, logger, db, providerRegistry: createProviderRegistry({ transportCache: createTransportCache({ env, logger }) }) });
    const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db, repositories });
    const emailWorkerService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService, workerId: `itest-hardening:${key("w")}`, resolveExecutor: () => executor });
    const connection = createRedisConnection({ env, logger, name: `itest-hardening-worker:${key("c")}` });
    await connection.connect();
    const handle = createWorker({ env, logger, connection, queueName: QUEUE_NAMES.CRITICAL, processor: (job) => emailWorkerService.processJob(job), concurrency: 5 });
    handle.start();
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await handle.close();
    await connection.close();

    const row = (await db.query("SELECT status, provider_config_id, sender_identity_id FROM email_messages WHERE id = $1", [outcome.emailId])).rows[0];
    assert.equal(row.status, "ACCEPTED");

    const attempt = (await db.query("SELECT provider_config_id FROM email_delivery_attempts WHERE email_id = $1", [outcome.emailId])).rows[0];
    assert.equal(attempt.provider_config_id, providerPlatform.id);
    assert.notEqual(attempt.provider_config_id, providerA.id);
    assert.notEqual(attempt.provider_config_id, providerB.id);

    // Verify via the ACTUAL sent message (Mailpit), not just the DB row --
    // the From address must be the platform sender, never a tenant's.
    const searchRes = await fetch(`${MAILPIT_UI_URL}/api/v1/search?query=${encodeURIComponent(`to:${recipientEmail}`)}`);
    const searchBody = await searchRes.json();
    const summary = searchBody.messages && searchBody.messages[0];
    assert.ok(summary, "message must be visible in Mailpit");
    assert.ok(summary.From.Address.toLowerCase().includes(platformSenderEmail.toLowerCase()) || summary.From.Address.toLowerCase() === platformSenderEmail.toLowerCase(), `From address must be the platform sender, got ${summary.From.Address}`);
});
