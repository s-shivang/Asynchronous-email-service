// Real PostgreSQL + real Redis + real BullMQ, using the ACTUAL email-worker
// role's BullMQ Worker consuming jobs published by the ACTUAL outbox
// publisher -- the full pipeline, with an injected phase3TestExecutor
// (deterministic outcomes; no SMTP anywhere). INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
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
const { createEmailCancellationService } = require("../../src/services/emailCancellation.service");
const { createPhase3TestExecutor } = require("../../src/execution/phase3TestExecutor");
const { getRole } = require("../../src/roles");
const { createShutdownController } = require("../../src/utils/gracefulShutdown");
const { testEnvSource } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";

const env = enabled
    ? loadEnv({
          source: testEnvSource({
              DATABASE_URL: process.env.DATABASE_URL,
              REDIS_URL: process.env.REDIS_URL,
              REDIS_KEY_PREFIX: "triostack:email:itest-worker",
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
const key = (label) => `itest-worker:${label}:${Date.now()}:${(keySeq += 1)}`;
const SCOPE = { tenantId: "900", organizationId: "901" };

test.before(async () => {
    if (!enabled) return;
    db = createDatabase({ env, logger });
    redis = createRedisConnection({ env, logger, name: "itest-worker" });
    await redis.connect();
    // Clear this file's Redis namespace before running: BullMQ job ids are
    // deterministic from the email's BIGSERIAL id, and other integration
    // test files TRUNCATE ... RESTART IDENTITY, so a leftover completed job
    // from a previous run can collide with a freshly created email's id and
    // silently no-op this run's Queue.add() (BullMQ ignores add() for an
    // existing job id). Safe here because --test-concurrency=1 runs files
    // sequentially and this Redis instance (port 6390) is dedicated to this
    // project's dev/test use.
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
test.beforeEach(() => {
    sink.lines.length = 0;
});

const createTestEmail = async ({ priority = "transactional", idempotencyKey = key("accept") } = {}) =>
    db.withTransaction(async (client) => {
        const message = await repositories.emails.insert(client, {
            tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
            eventCode: "test.event", templateCode: "test_template", providerConfigId: null, senderIdentityId: null,
            classification: "STANDARD", priority, queueName: priority === "critical" ? "email-critical" : "email-transactional",
            contentMode: "TEMPLATE", subject: null, renderedHtml: null, renderedText: null, templateData: null, replyTo: null,
            status: "QUEUED", idempotencyKey, requestId: "itest", metadata: {},
        });
        await repositories.recipients.insertMany(client, { emailId: message.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, recipients: [{ type: "TO", email: "test@example.com", normalized: "test@example.com", name: null }] });
        await repositories.statusTransitions.append(client, { emailId: message.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, fromStatus: null, toStatus: "QUEUED", reason: "accepted", actorType: "SERVICE", userId: null, requestId: "itest" });
        const outbox = await repositories.outbox.insertPending(client, {
            emailId: message.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, queueName: message.queue_name,
            jobName: JOB_NAMES.SEND_EMAIL, jobId: buildJobId.email(message.id), payload: { email_id: message.id },
        });
        return { message, outbox };
    });

const emailRow = async (id) => (await db.query("SELECT * FROM email_messages WHERE id = $1", [id])).rows[0];
const attemptsFor = async (emailId) => (await db.query("SELECT * FROM email_delivery_attempts WHERE email_id = $1 ORDER BY attempt_no", [emailId])).rows;
const transitionsFor = async (emailId) => (await db.query("SELECT * FROM email_status_transitions WHERE email_id = $1 ORDER BY id", [emailId])).rows;
const outboxFor = async (emailId) => (await db.query("SELECT * FROM email_outbox WHERE email_id = $1 ORDER BY id", [emailId])).rows;
const dlqFor = async (emailId) => (await db.query("SELECT * FROM email_dlq_entries WHERE email_id = $1", [emailId])).rows;

/** Publishes every currently-PENDING-and-due outbox row via the real publisher. */
const publishPending = async () => createOutboxPublisherService({ env, logger, db, queues, publisherId: `itest:${key("pub")}` }).tick();

/**
 * Runs a BullMQ Worker against the real queue with the given executor wired
 * in, processes exactly the jobs currently waiting (polls briefly), then
 * closes the worker. This is the ACTUAL production processor
 * (createEmailWorkerService) driven by the ACTUAL BullMQ Worker
 * (queue/workerFactory.js) -- only the executor is swapped for the
 * deterministic Phase 3 test double.
 */
const runWorkerOnce = async ({ executor, env: envOverride = env, queueName = QUEUE_NAMES.TRANSACTIONAL, workerId = `itest-worker:${key("w")}`, waitMs = 800 }) => {
    const deliveryAttemptService = createDeliveryAttemptService({ env: envOverride, logger, db, repositories });
    const emailWorkerService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService, workerId, resolveExecutor: () => executor });
    // A DEDICATED connection per Worker, never the shared file-level `redis`:
    // BullMQ's Worker hardcodes shared:false on its own RedisConnection, so
    // Worker.close() unconditionally quits whatever connection it was given
    // -- reusing `redis` here would close it out from under every other test
    // (see the same fix and reasoning in src/roles/worker.role.js).
    const connection = createRedisConnection({ env: envOverride, logger, name: `runWorkerOnce:${workerId}` });
    await connection.connect();
    const handle = createWorker({ env: envOverride, logger, connection, queueName, processor: (job) => emailWorkerService.processJob(job), concurrency: 5 });
    handle.start();
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    await handle.close();
    await connection.close();
};

test("full pipeline: accept -> publish -> worker SUCCESS -> ACCEPTED, one attempt, recipients advanced, real BullMQ job consumed", { skip }, async () => {
    const { message } = await createTestEmail();
    await publishPending();
    await runWorkerOnce({ executor: createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS", providerMessageId: "pm-1" } }) });

    const row = await emailRow(message.id);
    assert.equal(row.status, "ACCEPTED");
    assert.equal(row.attempt_count, 1);
    assert.equal(row.provider_message_id, "pm-1");

    const attempts = await attemptsFor(message.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].attempt_no, 1);
    assert.equal(attempts[0].result, "SUCCESS");
    assert.ok(attempts[0].started_at && attempts[0].completed_at);

    const transitions = await transitionsFor(message.id);
    assert.deepEqual(transitions.map((t) => [t.from_status, t.to_status]), [
        [null, "QUEUED"],
        ["QUEUED", "PROCESSING"],
        ["PROCESSING", "ACCEPTED"],
    ]);

    const recipients = (await db.query("SELECT status FROM email_recipients WHERE email_id = $1", [message.id])).rows;
    assert.ok(recipients.every((r) => r.status === "ACCEPTED"));

    const job = await queues.get("email-transactional").getJob(`email-${message.id}`);
    assert.equal(job.finishedOn > 0, true); // BullMQ actually processed and completed this job
});

test("retryable failure schedules a real retry job with a distinct id, at the correct future time; a second worker pass after the delay succeeds", { skip }, async () => {
    // A delay comfortably longer than runWorkerOnce's own polling window, so
    // the "not due yet" assertion below is meaningful rather than racing it.
    const retryEnv = { ...env, EMAIL_RETRY_BASE_DELAY_MS: 3000, EMAIL_RETRY_MAX_DELAY_MS: 4000 };
    const { message } = await createTestEmail();
    await publishPending();
    await runWorkerOnce({ env: retryEnv, executor: createPhase3TestExecutor({ outcomes: [{ outcome: "RETRYABLE_FAILURE", error: { code: "ETIMEDOUT", message: "timed out" } }, { outcome: "SUCCESS" }] }) });

    let row = await emailRow(message.id);
    assert.equal(row.status, "RETRY_WAIT");
    assert.equal(row.attempt_count, 1);
    assert.ok(row.next_retry_at);

    const outboxRows = await outboxFor(message.id);
    assert.equal(outboxRows.length, 2);
    assert.equal(outboxRows[0].status, "PUBLISHED");
    assert.equal(outboxRows[1].status, "PENDING");
    assert.equal(outboxRows[1].job_id, `email-${message.id}-retry-2`);
    assert.ok(outboxRows[1].available_at.getTime() > outboxRows[0].created_at.getTime());

    // Not due yet: publishing now must not claim the retry row.
    const tooEarly = await publishPending();
    assert.equal((await outboxFor(message.id))[1].status, "PENDING");
    assert.ok(tooEarly.claimed === 0 || (await outboxFor(message.id))[1].status === "PENDING");

    // Wait out the retry delay, then publish + run the worker again.
    await new Promise((resolve) => setTimeout(resolve, 3300));
    await publishPending();
    await runWorkerOnce({ executor: createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS" } }) });

    row = await emailRow(message.id);
    assert.equal(row.status, "ACCEPTED");
    assert.equal(row.attempt_count, 2);
    const attempts = await attemptsFor(message.id);
    assert.deepEqual(attempts.map((a) => [a.attempt_no, a.result]), [
        [1, "RETRYABLE_FAILURE"],
        [2, "SUCCESS"],
    ]);
});

test("retry schedule is exhausted after EMAIL_RETRY_MAX_ATTEMPTS: FAILED_TERMINAL + exactly one DLQ entry, no further outbox rows", { skip }, async () => {
    const maxAttempts = env.EMAIL_RETRY_MAX_ATTEMPTS; // 6 by default
    const { message } = await createTestEmail();
    await publishPending();

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        await runWorkerOnce({ executor: createPhase3TestExecutor({ outcomes: { outcome: "RETRYABLE_FAILURE", error: { code: "ETIMEDOUT", message: `attempt ${attempt}` } } }) });
        const current = await emailRow(message.id);
        if (current.status === "FAILED_TERMINAL") break;
        await new Promise((resolve) => setTimeout(resolve, 250));
        await db.query("UPDATE email_outbox SET available_at = now() WHERE email_id = $1 AND status = 'PENDING'", [message.id]);
        await publishPending();
    }

    const row = await emailRow(message.id);
    assert.equal(row.status, "FAILED_TERMINAL");
    assert.equal(row.attempt_count, maxAttempts);

    const attempts = await attemptsFor(message.id);
    assert.equal(attempts.length, maxAttempts);
    assert.ok(attempts.every((a) => a.result === "RETRYABLE_FAILURE"));

    const dlq = await dlqFor(message.id);
    assert.equal(dlq.length, 1);
    assert.equal(dlq[0].terminal_reason, "retry_budget_exhausted");
    assert.equal(dlq[0].attempt_count, maxAttempts);
    assert.equal(dlq[0].status, "OPEN");

    const outboxRows = await outboxFor(message.id);
    assert.ok(outboxRows.every((r) => r.status !== "PENDING"), "no further retry was scheduled past the budget");
});

test("permanent failure: FAILED_TERMINAL + DLQ on the first attempt, no retry outbox row", { skip }, async () => {
    const { message } = await createTestEmail();
    await publishPending();
    await runWorkerOnce({ executor: createPhase3TestExecutor({ outcomes: { outcome: "PERMANENT_FAILURE", error: { type: "INVALID_RECIPIENT", message: "no such mailbox" } } }) });

    const row = await emailRow(message.id);
    assert.equal(row.status, "FAILED_TERMINAL");
    assert.equal(row.attempt_count, 1);

    const dlq = await dlqFor(message.id);
    assert.equal(dlq.length, 1);
    assert.equal(dlq[0].terminal_reason, "INVALID_RECIPIENT");
    assert.equal(dlq[0].tenant_id, SCOPE.tenantId);

    const outboxRows = await outboxFor(message.id);
    assert.equal(outboxRows.length, 1); // only the original row -- no retry was ever scheduled
});

test("ambiguous failure: DELIVERY_UNKNOWN, no automatic resend, no DLQ", { skip }, async () => {
    const { message } = await createTestEmail();
    await publishPending();
    await runWorkerOnce({ executor: createPhase3TestExecutor({ outcomes: { outcome: "AMBIGUOUS", error: { message: "connection dropped after DATA" } } }) });

    const row = await emailRow(message.id);
    assert.equal(row.status, "DELIVERY_UNKNOWN");

    // Give the queue a second chance to (incorrectly) redeliver/resend -- it must not.
    await publishPending();
    await runWorkerOnce({ executor: createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS" } }) });
    assert.equal((await emailRow(message.id)).status, "DELIVERY_UNKNOWN");
    assert.equal((await dlqFor(message.id)).length, 0);
    assert.equal((await attemptsFor(message.id)).length, 1, "no second attempt was ever recorded");
});

test("cancellation race: cancelled after publish but before the worker runs -- no execution, no attempt row, no send, email stays CANCELLED", { skip }, async () => {
    const { message } = await createTestEmail();
    await publishPending(); // job is now in BullMQ

    // Cancel exactly like the real API does.
    const cancellation = createEmailCancellationService({ logger, db, repositories });
    const result = await cancellation.cancel({ id: message.id, scope: { ...SCOPE, actorType: "USER", userId: "5" }, requestId: "cancel-1" });
    assert.equal(result.status, "CANCELLED");

    const executor = createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS" } });
    await runWorkerOnce({ executor });

    assert.equal(executor.calls.length, 0, "the executor must never run for a cancelled email");
    const row = await emailRow(message.id);
    assert.equal(row.status, "CANCELLED");
    assert.equal((await attemptsFor(message.id)).length, 0, "no delivery attempt represents a provider submission");
    assert.equal((await dlqFor(message.id)).length, 0);
});

test("duplicate BullMQ delivery of an already-completed job does not duplicate execution or state", { skip }, async () => {
    const { message } = await createTestEmail();
    await publishPending();
    const executor = createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS" } });
    const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db, repositories });
    const emailWorkerService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService, workerId: "dup-test", resolveExecutor: () => executor });

    const job = await queues.get("email-transactional").getJob(`email-${message.id}`);
    assert.ok(job);
    const first = await emailWorkerService.processJob(job);
    assert.equal(first.status, "ACCEPTED");

    // Manually redeliver the SAME job data a second time (simulating BullMQ's
    // at-least-once redelivery after a stalled/crashed worker).
    const second = await emailWorkerService.processJob({ id: job.id, data: job.data });
    assert.deepEqual(second, { skipped: "final" });
    assert.equal(executor.calls.length, 1, "executor must run exactly once across both deliveries");
    assert.equal((await attemptsFor(message.id)).length, 1);
});

test("worker crash simulation: completion transaction fails after the attempt started -- rolls back cleanly, message stuck PROCESSING (documented limitation), a stale redelivery does not re-execute or duplicate anything", { skip }, async () => {
    const { message } = await createTestEmail();
    await publishPending();

    const failingRepos = {
        ...repositories,
        emails: {
            ...repositories.emails,
            markAcceptedInScope: async () => {
                throw new Error("simulated crash: DB connection lost right after the provider call succeeded");
            },
        },
    };
    const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db, repositories: failingRepos });
    const emailWorkerService = createEmailWorkerService({ logger, db, repositories: failingRepos, deliveryAttemptService, workerId: "crash-test", resolveExecutor: () => createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS" } }) });

    const job = await queues.get("email-transactional").getJob(`email-${message.id}`);
    await assert.rejects(emailWorkerService.processJob(job), /simulated crash/);

    // The claim (email -> PROCESSING, attempt row started) already committed
    // in its OWN transaction before the executor ran; the completion
    // transaction rolled back entirely -- exactly the documented ambiguity.
    const row = await emailRow(message.id);
    assert.equal(row.status, "PROCESSING");
    const attempts = await attemptsFor(message.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].completed_at, null, "the attempt row's own transaction rolled back its completion fields");
    assert.equal(attempts[0].result, null);

    // A stale/duplicate redelivery for the same email must not re-execute:
    // PROCESSING is not a claimable status.
    const executor2 = createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS" } });
    const recoveryService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService: createDeliveryAttemptService({ env, logger, db, repositories }), workerId: "recovery", resolveExecutor: () => executor2 });
    const redelivered = await recoveryService.processJob({ id: "redelivered-job", data: { emailId: message.id, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, queueName: "email-transactional", outboxId: "999" } });
    assert.deepEqual(redelivered, { skipped: "in_progress" });
    assert.equal(executor2.calls.length, 0);
});

test("production default (no executor wired) leaves a real published job's email completely untouched -- feature-disabled path against the real pipeline", { skip }, async () => {
    const { message } = await createTestEmail();
    await publishPending();

    const deliveryAttemptService = createDeliveryAttemptService({ env, logger, db, repositories });
    // No resolveExecutor override -- this is the exact production default worker.role.js uses.
    const emailWorkerService = createEmailWorkerService({ logger, db, repositories, deliveryAttemptService, workerId: "prod-default" });
    const connection = createRedisConnection({ env, logger, name: "prod-default-worker" });
    await connection.connect();
    const handle = createWorker({ env, logger, connection, queueName: QUEUE_NAMES.TRANSACTIONAL, processor: (job) => emailWorkerService.processJob(job), concurrency: 5 });
    handle.start();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await handle.close();
    await connection.close();

    const row = await emailRow(message.id);
    assert.equal(row.status, "QUEUED", "a legitimate queued email must be left completely untouched when no provider is registered");
    assert.equal(row.attempt_count, 0);
    assert.equal((await attemptsFor(message.id)).length, 0);
    assert.ok(sink.text().includes("worker.execution_disabled"));
});

test("real worker.role.js boots with real BullMQ Workers for critical + transactional, executionEnabled:true (Phase 4 SMTP executor), readiness true, and shuts down cleanly", { skip }, async () => {
    const roleEnv = loadEnv({
        source: testEnvSource({ DATABASE_URL: env.DATABASE_URL, REDIS_URL: env.REDIS_URL, PROCESS_ROLE: "email-worker", REDIS_KEY_PREFIX: "triostack:email:itest-worker-role" }),
        loadDotenv: false,
    });
    const roleSink = createMemorySink();
    const roleLogger = createLogger({ sink: roleSink, level: "debug" });
    const shutdown = createShutdownController({ logger: roleLogger, timeoutMs: 10000, exit: () => {} });
    const handle = await getRole("email-worker").start({ env: roleEnv, logger: roleLogger, shutdown });
    try {
        assert.equal(handle.workers.length, 2);
        assert.deepEqual(await handle.readiness.check(), { ready: true, checks: { database: true, redis: true, queues: true } });
        assert.ok(roleSink.text().includes('"executionEnabled":true'));
        // Give each Worker's internal setup (stalled-check timer, lock
        // manager, blocking connection) time to settle before closing it --
        // shutting down a BullMQ Worker moments after construction races its
        // own startup, same precedent as the Phase 1 role-boot test in
        // tests/integration/infrastructure.test.js.
        await new Promise((resolve) => setTimeout(resolve, 350));
    } finally {
        const result = await shutdown.shutdown("test");
        assert.equal(result.ok, true);
    }
});
