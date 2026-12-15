// Phase 13 hardening (review finding #7: SMTP host SSRF / private-network
// policy). Exercises the REAL DNS resolution path, REAL Mailpit, and the
// REAL worker/executor pipeline -- distinct from smtpDestinationPolicy's own
// unit tests, which use an injected `lookup` and never touch a real socket.
// INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const dnsPromises = require("dns").promises;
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
const { resolveAndValidateSmtpDestination, SmtpDestinationPolicyError } = require("../../src/security/smtpDestinationPolicy");
const { testEnvSource } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";
const MAILPIT_UI_URL = process.env.MAILPIT_UI_URL || "http://127.0.0.1:8025";

const env = enabled
    ? loadEnv({
          source: testEnvSource({
              DATABASE_URL: process.env.DATABASE_URL,
              REDIS_URL: process.env.REDIS_URL,
              REDIS_KEY_PREFIX: "triostack:email:itest-smtp-policy",
              STARTUP_DEPENDENCY_TIMEOUT_MS: "5000",
          }),
          loadDotenv: false,
      })
    : null;
// Same base config, but as if this were a real production deployment with
// no private-network allowance -- the "normal SaaS behavior" the policy is
// built for.
const prodEnv = enabled ? { ...env, NODE_ENV: "production", EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS: false } : null;

const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });
const repositories = createRepositories();

let db;
let redis;
let queues;
let keySeq = 0;
const key = (label) => `itest-smtp-policy:${label}:${Date.now()}:${(keySeq += 1)}`;
const emailSafeKey = (label) => key(label).replace(/:/g, "-");
const SCOPE = { tenantId: "940", organizationId: "941" };
const TABLES = ["email_sender_identities", "email_provider_configs", "email_status_transitions", "email_idempotency_keys", "email_dlq_entries", "email_outbox", "email_delivery_attempts", "email_recipients", "email_messages"];

test.before(async () => {
    if (!enabled) return;
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    redis = createRedisConnection({ env, logger, name: "itest-smtp-policy" });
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

const mailpitConfig = (overrides = {}) => ({ host: "127.0.0.1", port: 1025, secure: false, ...overrides });
const scopeCtx = (scope) => ({ tenantId: scope.tenantId, organizationId: scope.organizationId, userId: null, actorType: "SYSTEM" });
const providerConfigService = (envForService = env) =>
    createProviderConfigService({
        env: envForService,
        logger,
        db,
        repositories,
        providerRegistry: createProviderRegistry({ transportCache: createTransportCache({ env: envForService, logger }), env: envForService, logger }),
        transportCache: createTransportCache({ env: envForService, logger }),
    });
const senderIdentityService = () => createSenderIdentityService({ logger, db, repositories });

test("real DNS: a hostname resolving to a public IP (smtp.gmail.com) is allowed by the policy", { skip }, async (t) => {
    let result;
    try {
        result = await resolveAndValidateSmtpDestination({ host: "smtp.gmail.com", port: 587, env: prodEnv, logger });
    } catch (error) {
        if (error instanceof SmtpDestinationPolicyError) throw error; // a real policy rejection is a real failure
        t.skip(`no real DNS/network available in this environment: ${error.message}`);
        return;
    }
    assert.ok(result.resolvedAddress);
    assert.equal(result.hostname, "smtp.gmail.com");
});

test("production + private networks disabled: a REAL connection test against Mailpit is rejected (authoritative connect-time check)", { skip }, async () => {
    // Created under the permissive dev/test env (save-time check passes) --
    // the connect-time check, run with a PRODUCTION-configured service
    // instance, is what actually blocks it.
    const created = await providerConfigService().create({ scope: scopeCtx(SCOPE), body: { provider_code: "smtp", display_name: "Prod-blocked Mailpit", config: mailpitConfig() } });
    await assert.rejects(providerConfigService(prodEnv).testConnection({ id: created.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId }), (error) => {
        assert.equal(error.code, "UNPROCESSABLE");
        assert.ok(error.message.includes("SMTP_DESTINATION_NOT_ALLOWED") || (error.details && JSON.stringify(error.details).includes("SMTP_DESTINATION_NOT_ALLOWED")));
        return true;
    });
});

test("explicit infrastructure allowlist permits the SAME private destination in production", { skip }, async () => {
    const created = await providerConfigService().create({ scope: scopeCtx(SCOPE), body: { provider_code: "smtp", display_name: "Allowlisted Mailpit", config: mailpitConfig() } });
    const allowlistedProdEnv = { ...prodEnv, EMAIL_SMTP_PRIVATE_ALLOWLIST: "127.0.0.1" };
    const result = await providerConfigService(allowlistedProdEnv).testConnection({ id: created.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId });
    assert.equal(result.status, "CONNECTED");
});

test("a production email-worker executor blocks a private-destination provider at send time: FAILED_TERMINAL + DLQ, POLICY-classified, Mailpit receives nothing", { skip }, async () => {
    const provider = await providerConfigService().create({ scope: scopeCtx(SCOPE), body: { provider_code: "smtp", display_name: "Prod pipeline block", config: mailpitConfig() } });
    await senderIdentityService().create({ scope: scopeCtx(SCOPE), body: { provider_config_id: provider.id, display_name: "No Reply", email_address: `noreply-${emailSafeKey("s")}@example.com`, active: true, is_default: true } });

    const recipientEmail = `blocked-${emailSafeKey("r")}@example.com`;
    const message = await db.withTransaction(async (client) => {
        const m = await repositories.emails.insert(client, {
            tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
            eventCode: "test.event", templateCode: undefined, providerConfigId: provider.id, senderIdentityId: null,
            classification: "STANDARD", priority: "transactional", queueName: "email-transactional",
            contentMode: "RAW", subject: "Blocked by policy", renderedHtml: "<p>hi</p>", renderedText: "hi", templateData: null, replyTo: null,
            status: "QUEUED", idempotencyKey: key("idem"), requestId: "itest", metadata: {},
        });
        await repositories.recipients.insertMany(client, { emailId: m.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, recipients: [{ type: "TO", email: recipientEmail, normalized: recipientEmail, name: null }] });
        await repositories.statusTransitions.append(client, { emailId: m.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, fromStatus: null, toStatus: "QUEUED", reason: "accepted", actorType: "SERVICE", userId: null, requestId: "itest" });
        await repositories.outbox.insertPending(client, { emailId: m.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, queueName: m.queue_name, jobName: JOB_NAMES.SEND_EMAIL, jobId: buildJobId.email(m.id), payload: { email_id: m.id } });
        return m;
    });

    await createOutboxPublisherService({ env, logger, db, queues, publisherId: `itest:${key("pub")}` }).tick();

    const executor = createSmtpEmailExecutor({ env: prodEnv, logger, db, providerRegistry: createProviderRegistry({ transportCache: createTransportCache({ env: prodEnv, logger }), env: prodEnv, logger }) });
    const deliveryAttemptService = createDeliveryAttemptService({ env: prodEnv, logger, db, repositories });
    const emailWorkerService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService, workerId: `itest-policy:${key("w")}`, resolveExecutor: () => executor });
    const connection = createRedisConnection({ env, logger, name: `itest-policy-worker:${key("c")}` });
    await connection.connect();
    const handle = createWorker({ env, logger, connection, queueName: QUEUE_NAMES.TRANSACTIONAL, processor: (job) => emailWorkerService.processJob(job), concurrency: 5 });
    handle.start();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await handle.close();
    await connection.close();

    const row = (await db.query("SELECT * FROM email_messages WHERE id = $1", [message.id])).rows[0];
    assert.equal(row.status, "FAILED_TERMINAL");
    const attempts = (await db.query("SELECT * FROM email_delivery_attempts WHERE email_id = $1", [message.id])).rows;
    assert.equal(attempts[0].error_class, "POLICY");
    assert.equal(attempts[0].error_code, "SMTP_DESTINATION_NOT_ALLOWED");
    const dlq = (await db.query("SELECT * FROM email_dlq_entries WHERE email_id = $1", [message.id])).rows;
    assert.equal(dlq.length, 1);

    const mailpitRes = await fetch(`${MAILPIT_UI_URL}/api/v1/search?query=${encodeURIComponent(`to:${recipientEmail}`)}`);
    const mailpitBody = await mailpitRes.json();
    assert.equal(mailpitBody.messages && mailpitBody.messages[0], undefined);
});

test("anti-DNS-rebinding: Nodemailer never independently re-resolves the hostname -- a send to a hostname that does NOT exist in real DNS still succeeds because the pre-resolved (validated) IP is what the transport actually connects to", { skip }, async () => {
    const FAKE_HOSTNAME = `mailpit-${emailSafeKey("fake")}.invalid.test`;
    const originalLookup = dnsPromises.lookup;
    // Only this exact fake hostname is special-cased; anything else uses the
    // real resolver so this stays a narrow, self-contained patch. This is
    // the SAME dns.promises.lookup smtpDestinationPolicy.js's
    // resolveAndValidateSmtpDestination calls by default (no injected
    // `lookup` override anywhere in this test), so it exercises the REAL
    // production code path end to end.
    dnsPromises.lookup = async (hostname, options) => {
        if (hostname === FAKE_HOSTNAME) {
            return options && options.all ? [{ address: "127.0.0.1", family: 4 }] : { address: "127.0.0.1", family: 4 };
        }
        return originalLookup(hostname, options);
    };

    try {
        const provider = await providerConfigService().create({ scope: scopeCtx(SCOPE), body: { provider_code: "smtp", display_name: "Rebinding proof", config: mailpitConfig({ host: FAKE_HOSTNAME }) } });
        await senderIdentityService().create({ scope: scopeCtx(SCOPE), body: { provider_config_id: provider.id, display_name: "No Reply", email_address: `noreply-${emailSafeKey("s")}@example.com`, active: true, is_default: true } });

        const recipientEmail = `rebind-${emailSafeKey("r")}@example.com`;
        const message = await db.withTransaction(async (client) => {
            const m = await repositories.emails.insert(client, {
                tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
                eventCode: "test.event", templateCode: undefined, providerConfigId: provider.id, senderIdentityId: null,
                classification: "STANDARD", priority: "transactional", queueName: "email-transactional",
                contentMode: "RAW", subject: "Rebinding proof", renderedHtml: "<p>hi</p>", renderedText: "hi", templateData: null, replyTo: null,
                status: "QUEUED", idempotencyKey: key("idem"), requestId: "itest", metadata: {},
            });
            await repositories.recipients.insertMany(client, { emailId: m.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, recipients: [{ type: "TO", email: recipientEmail, normalized: recipientEmail, name: null }] });
            await repositories.statusTransitions.append(client, { emailId: m.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, fromStatus: null, toStatus: "QUEUED", reason: "accepted", actorType: "SERVICE", userId: null, requestId: "itest" });
            await repositories.outbox.insertPending(client, { emailId: m.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, queueName: m.queue_name, jobName: JOB_NAMES.SEND_EMAIL, jobId: buildJobId.email(m.id), payload: { email_id: m.id } });
            return m;
        });

        await createOutboxPublisherService({ env, logger, db, queues, publisherId: `itest:${key("pub")}` }).tick();

        const executor = createSmtpEmailExecutor({ env, logger, db, providerRegistry: createProviderRegistry({ transportCache: createTransportCache({ env, logger }), env, logger }) });
        const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db, repositories });
        const emailWorkerService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService, workerId: `itest-rebind:${key("w")}`, resolveExecutor: () => executor });
        const connection = createRedisConnection({ env, logger, name: `itest-rebind-worker:${key("c")}` });
        await connection.connect();
        const handle = createWorker({ env, logger, connection, queueName: QUEUE_NAMES.TRANSACTIONAL, processor: (job) => emailWorkerService.processJob(job), concurrency: 5 });
        handle.start();
        await new Promise((resolve) => setTimeout(resolve, 1200));
        await handle.close();
        await connection.close();

        const row = (await db.query("SELECT * FROM email_messages WHERE id = $1", [message.id])).rows[0];
        // If Nodemailer had independently re-resolved FAKE_HOSTNAME (a
        // hostname that does not exist in real DNS), this would be
        // RETRY_WAIT/FAILED_TERMINAL with ENOTFOUND -- ACCEPTED proves the
        // connection actually used the pre-validated 127.0.0.1.
        assert.equal(row.status, "ACCEPTED");

        const mailpitRes = await fetch(`${MAILPIT_UI_URL}/api/v1/search?query=${encodeURIComponent(`to:${recipientEmail}`)}`);
        const mailpitBody = await mailpitRes.json();
        assert.ok(mailpitBody.messages && mailpitBody.messages[0], "message must actually be visible in Mailpit");
    } finally {
        dnsPromises.lookup = originalLookup;
    }
});
