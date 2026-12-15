// Simplified template integration: CRUD, scope hierarchy (ORGANIZATION overrides
// TENANT), immutable acceptance-time rendered snapshot (unaffected by later edits
// or deletes), test-send through Mailpit, and durable daily test-send rate limit.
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
const { createEmailAcceptanceService } = require("../../src/services/emailAcceptance.service");
const { createTemplateService } = require("../../src/services/template.service");
const { createTemplateTestSendService } = require("../../src/services/templateTestSend.service");
const { createTemplateResolver } = require("../../src/templates/templateResolver");
const { parseEmailAddress } = require("../../src/utils/emailAddress");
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
    "email_templates",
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
const testSendService = () => createTemplateTestSendService({ env, logger, db, repositories });
const acceptanceService = () => createEmailAcceptanceService({ env, logger, db, repositories, templateResolver: createTemplateResolver({ db, repositories }) });

const internalScope = (scope, extra = {}) => ({ tenantId: scope.tenantId, organizationId: scope.organizationId, userId: null, softwareId: null, actorType: "SERVICE", authType: "tenant", caller: "bff", idempotencyKey: key("idem"), ...extra });

const publishPending = async () => createOutboxPublisherService({ env, logger, db, queues, publisherId: `itest:${key("pub")}` }).tick();
const realSmtpExecutor = () => createSmtpEmailExecutor({ env, logger, db });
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

test("template CRUD lifecycle + preview", { skip }, async () => {
    const code = uniqueCode("welcome");
    const created = await templateService().create({
        scope: internalScope(TENANT_A),
        body: {
            scope_type: "TENANT",
            template_code: code,
            name: "Welcome",
            subject_template: "Welcome {{customer.name}}",
            html_template: "<p>Hi {{customer.name}}</p>",
            text_template: "Hi {{customer.name}}",
            variable_schema: { type: "object", required: ["customer.name"], properties: { "customer.name": { type: "string" } } },
            sample_data: { customer: { name: "Sample" } },
        },
    });
    assert.equal(created.template_code, code);
    assert.equal(created.subject_template, "Welcome {{customer.name}}");

    const preview = await templateService().preview({ id: created.id, scope: internalScope(TENANT_A), body: {} });
    assert.equal(preview.subject, "Welcome Sample");
    assert.equal(preview.html, "<p>Hi Sample</p>");

    const updated = await templateService().update({
        id: created.id,
        scope: internalScope(TENANT_A),
        body: { subject_template: "Updated {{customer.name}}" },
    });
    assert.equal(updated.subject_template, "Updated {{customer.name}}");

    const deleted = await templateService().remove({ id: created.id, scope: internalScope(TENANT_A) });
    assert.deepEqual(deleted, { id: created.id, deleted: true });
});

test("template resolution hierarchy: ORGANIZATION overrides TENANT, never cross-tenant", { skip }, async () => {
    const code = uniqueCode("hierarchy_test");

    await templateService().create({
        scope: internalScope(TENANT_A),
        body: { scope_type: "TENANT", template_code: code, name: "Tenant default", subject_template: "TENANT SUBJECT", html_template: "<p>Tenant</p>" },
    });
    await templateService().create({
        scope: internalScope(TENANT_A),
        body: { scope_type: "ORGANIZATION", template_code: code, name: "Org override", subject_template: "ORG SUBJECT", html_template: "<p>Org</p>" },
    });

    const resolver = createTemplateResolver({ db, repositories });
    const forOrg1 = await resolver.resolve({ tenantId: TENANT_A.tenantId, organizationId: TENANT_A.organizationId, templateCode: code });
    assert.equal(forOrg1.template.subject_template, "ORG SUBJECT");

    const forOrg2 = await resolver.resolve({ tenantId: TENANT_A_ORG2.tenantId, organizationId: TENANT_A_ORG2.organizationId, templateCode: code });
    assert.equal(forOrg2.template.subject_template, "TENANT SUBJECT");

    await assert.rejects(
        () => resolver.resolve({ tenantId: TENANT_B.tenantId, organizationId: TENANT_B.organizationId, templateCode: code }),
        /no active template resolves/i
    );
});

test("immutable accepted content: updating or deleting a template after acceptance never changes queued email delivery", { skip }, async () => {
    const code = uniqueCode("freeze_test");
    const created = await templateService().create({
        scope: internalScope(TENANT_A),
        body: { scope_type: "TENANT", template_code: code, name: "Freeze test", subject_template: "V1 Subject", html_template: "<p>VERSION ONE CONTENT</p>" },
    });

    const recipientEmail = `freeze-${emailSafeKey("r")}@example.com`;
    const parsedRecipient = parseEmailAddress(recipientEmail);
    const accepted = await acceptanceService().accept({
        scope: internalScope(TENANT_A),
        body: { template_code: code, recipients: [{ type: "to", email: parsedRecipient }], priority: "transactional", classification: "STANDARD" },
        requestId: "itest-freeze",
    });

    // Edit AND delete template before the worker processes the queued email.
    await templateService().update({
        id: created.id,
        scope: internalScope(TENANT_A),
        body: { subject_template: "V2 Subject", html_template: "<p>VERSION TWO CONTENT</p>" },
    });
    await templateService().remove({ id: created.id, scope: internalScope(TENANT_A) });

    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    const finalRow = await emailRow(accepted.emailId);
    assert.equal(finalRow.status, "ACCEPTED");
    assert.equal(finalRow.template_id, null, "deleting template sets template_id=NULL while preserving rendered snapshot");
    assert.equal(finalRow.subject, "V1 Subject");
    assert.ok(finalRow.rendered_html.includes("VERSION ONE CONTENT"));

    const mailpitMessage = await mailpitMessageFor(recipientEmail);
    assert.ok(mailpitMessage, "the frozen-content email must actually be delivered to Mailpit");
    assert.equal(mailpitMessage.Subject, "V1 Subject");
});

test("test-send renders and delivers through Mailpit with classification TEST", { skip }, async () => {
    const code = uniqueCode("test_send_test");
    const created = await templateService().create({
        scope: internalScope(TENANT_A),
        body: {
            scope_type: "TENANT",
            template_code: code,
            name: "Test send",
            subject_template: "Test-send {{invoice.number}}",
            html_template: "<p>TEST SEND CONTENT</p>",
            variable_schema: { type: "object", required: ["invoice.number"], properties: { "invoice.number": { type: "string" } } },
        },
    });

    const recipientEmail = `testsend-${emailSafeKey("r")}@example.com`;
    const result = await testSendService().send({
        id: created.id,
        scope: internalScope(TENANT_A),
        body: { sample_data: { invoice: { number: "INV-99" } }, recipient: { email: recipientEmail } },
        requestId: "itest-testsend",
    });
    assert.equal(result.status, "QUEUED");

    await publishPending();
    await runWorkerOnce({ executor: realSmtpExecutor() });

    const finalRow = await emailRow(result.emailId);
    assert.equal(finalRow.status, "ACCEPTED");
    assert.equal(finalRow.classification, "TEST");
    assert.equal(finalRow.subject, "Test-send INV-99");

    const mailpitMessage = await mailpitMessageFor(recipientEmail);
    assert.ok(mailpitMessage);
    assert.equal(mailpitMessage.Subject, "Test-send INV-99");
});

test("EMAIL_TEST_SEND_DAILY_LIMIT is a durable per-(tenant, organization) throttle", { skip }, async () => {
    const LIMIT_TENANT = { tenantId: "935", organizationId: "936" };
    const LIMIT_TENANT_OTHER_ORG = { tenantId: "935", organizationId: "937" };

    const code = uniqueCode("test_send_limit");
    const created = await templateService().create({
        scope: internalScope(LIMIT_TENANT),
        body: { scope_type: "TENANT", template_code: code, name: "Limit test", subject_template: "Limit", html_template: "<p>content</p>" },
    });

    const limitedService = createTemplateTestSendService({ env: { ...env, EMAIL_TEST_SEND_DAILY_LIMIT: 1 }, logger, db, repositories });
    const first = await limitedService.send({
        id: created.id,
        scope: internalScope(LIMIT_TENANT),
        body: { recipient: { email: `limit1-${emailSafeKey("r")}@example.com` } },
        requestId: "itest-limit-1",
    });
    assert.equal(first.status, "QUEUED");

    await assert.rejects(
        () =>
            limitedService.send({
                id: created.id,
                scope: internalScope(LIMIT_TENANT, { idempotencyKey: `itest-limit-2-${Date.now()}` }),
                body: { recipient: { email: `limit2-${emailSafeKey("r")}@example.com` } },
                requestId: "itest-limit-2",
            }),
        (error) => error.code === "RATE_LIMITED" && error.status === 429
    );

    const codeOrg2 = uniqueCode("test_send_limit_org2");
    const createdOrg2 = await templateService().create({
        scope: internalScope(LIMIT_TENANT_OTHER_ORG),
        body: { scope_type: "ORGANIZATION", template_code: codeOrg2, name: "Other-org", subject_template: "Other org", html_template: "<p>content</p>" },
    });
    const otherOrgResult = await limitedService.send({
        id: createdOrg2.id,
        scope: internalScope(LIMIT_TENANT_OTHER_ORG),
        body: { recipient: { email: `limit-otherorg-${emailSafeKey("r")}@example.com` } },
        requestId: "itest-limit-otherorg",
    });
    assert.equal(otherOrgResult.status, "QUEUED");
});
