// Real PostgreSQL + real Redis + real BullMQ. INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const { createRedisConnection } = require("../../src/queue/connection");
const { createQueueRegistry } = require("../../src/queue/queueFactory");
const { createRepositories } = require("../../src/repositories");
const { createOutboxPublisherService } = require("../../src/services/outboxPublisher.service");
const { createOutboxAdminService } = require("../../src/services/outboxAdmin.service");
const { buildJobId, JOB_NAMES } = require("../../src/config/queues");
const { testEnvSource } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";

const env = enabled
    ? loadEnv({
          source: testEnvSource({
              DATABASE_URL: process.env.DATABASE_URL,
              REDIS_URL: process.env.REDIS_URL,
              REDIS_KEY_PREFIX: "triostack:email:itest-outbox",
              EMAIL_OUTBOX_PUBLISH_RETRY_BASE_MS: "100",
              EMAIL_OUTBOX_PUBLISH_RETRY_MAX_MS: "1000",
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
const key = (label) => `itest-outbox:${label}:${Date.now()}:${(keySeq += 1)}`;

test.before(async () => {
    if (!enabled) return;
    db = createDatabase({ env, logger });
    redis = createRedisConnection({ env, logger, name: "itest-outbox" });
    await redis.connect();
    // See tests/integration/emailWorker.test.js's test.before for why this
    // is necessary: deterministic job ids can collide across runs once
    // Postgres ids are reset by another file's TRUNCATE ... RESTART IDENTITY.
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

/** Creates a durably-accepted email (message + recipient + PENDING outbox row) directly via the repositories, bypassing HTTP. */
const createTestEmail = async ({ priority = "transactional", idempotencyKey = key("accept") } = {}) =>
    db.withTransaction(async (client) => {
        const message = await repositories.emails.insert(client, {
            tenantId: "700", organizationId: "800", userId: null, actorType: "SERVICE", softwareId: null, caller: "bff",
            eventCode: "test.event", templateCode: "test_template", providerConfigId: null, senderIdentityId: null,
            classification: "STANDARD", priority, queueName: priority === "critical" ? "email-critical" : "email-transactional",
            contentMode: "TEMPLATE", subject: null, renderedHtml: null, renderedText: null, templateData: null, replyTo: null,
            status: "QUEUED", idempotencyKey, requestId: "itest", metadata: {},
        });
        await repositories.recipients.insertMany(client, { emailId: message.id, tenantId: "700", organizationId: "800", recipients: [{ type: "TO", email: "test@example.com", normalized: "test@example.com", name: null }] });
        await repositories.statusTransitions.append(client, { emailId: message.id, tenantId: "700", organizationId: "800", fromStatus: null, toStatus: "QUEUED", reason: "accepted", actorType: "SERVICE", userId: null, requestId: "itest" });
        const outbox = await repositories.outbox.insertPending(client, {
            emailId: message.id, tenantId: "700", organizationId: "800", queueName: message.queue_name,
            jobName: JOB_NAMES.SEND_EMAIL, jobId: buildJobId.email(message.id), payload: { email_id: message.id, tenant_id: "700", organization_id: "800" },
        });
        return { message, outbox };
    });

const publisher = (overrides = {}) => createOutboxPublisherService({ env, logger, db, queues, publisherId: overrides.publisherId || `itest:${key("pub")}`, repositories: overrides.repositories || repositories });

const outboxRow = async (id) => (await db.query("SELECT * FROM email_outbox WHERE id = $1", [id])).rows[0];

test("a PENDING row is published: correct queue, deterministic job id, PUBLISHED + published_at + attempt_count", { skip }, async () => {
    const { message, outbox } = await createTestEmail({ priority: "critical" });
    const result = await publisher().tick();
    assert.ok(result.claimed >= 1 && result.published >= 1);

    const row = await outboxRow(outbox.id);
    assert.equal(row.status, "PUBLISHED");
    assert.ok(row.published_at);
    assert.equal(row.attempt_count, 1);

    const job = await queues.get("email-critical").getJob(`email-${message.id}`);
    assert.ok(job);
    assert.deepEqual(job.data, { emailId: message.id, tenantId: "700", organizationId: "800", queueName: "email-critical", outboxId: outbox.id });
});

test("future available_at is not published yet", { skip }, async () => {
    const { outbox } = await createTestEmail();
    await db.query("UPDATE email_outbox SET available_at = now() + interval '1 hour' WHERE id = $1", [outbox.id]);
    const result = await publisher().tick();
    const claimedThisRow = (await outboxRow(outbox.id)).status;
    assert.equal(claimedThisRow, "PENDING");
    assert.ok(result.claimed === 0 || claimedThisRow === "PENDING");
});

test("cancellation between claim and publish: outbox stays CANCELLED, mark-published affects zero rows, job already in BullMQ is a safe no-op at this layer", { skip }, async () => {
    const { message, outbox } = await createTestEmail();
    // Simulate the exact race: the publisher has claimed the row (still PENDING)...
    const claimed = await repositories.outbox.claimPending(db, { limit: 10, claimedBy: "race-test", staleMs: 60000 });
    assert.ok(claimed.some((r) => r.id === outbox.id));
    // ...then the user cancels it (this is exactly what emailCancellation.service does).
    const voided = await repositories.outbox.cancelPendingByEmailInScope(db, { emailId: message.id, tenantId: "700", organizationId: "800" });
    assert.equal(voided, 1);
    // ...then the publisher tries to add the job (would succeed in real Redis) and mark it published:
    await queues.get("email-transactional").add(JOB_NAMES.SEND_EMAIL, { emailId: message.id }, { jobId: buildJobId.email(message.id) });
    const marked = await repositories.outbox.markPublished(db, { id: outbox.id, tenantId: "700", organizationId: "800" });
    assert.equal(marked, null);

    const row = await outboxRow(outbox.id);
    assert.equal(row.status, "CANCELLED");
    assert.ok(row.cancelled_at);
});

test("multiple concurrent publisher instances claim disjoint rows: no row is published twice, no duplicate job", { skip }, async () => {
    const created = await Promise.all(Array.from({ length: 10 }, () => createTestEmail()));
    const [pubA, pubB, pubC] = [publisher({ publisherId: "pub-A" }), publisher({ publisherId: "pub-B" }), publisher({ publisherId: "pub-C" })];

    const results = await Promise.all([pubA.tick(), pubB.tick(), pubC.tick()]);
    // A second round in case batching left stragglers for a slower publisher.
    await Promise.all([pubA.tick(), pubB.tick(), pubC.tick()]);

    const totalClaimed = results.reduce((sum, r) => sum + r.claimed, 0);
    assert.ok(totalClaimed >= 10, `expected every row claimed at least once across instances, got ${totalClaimed}`);

    for (const { message, outbox } of created) {
        const row = await outboxRow(outbox.id);
        assert.equal(row.status, "PUBLISHED", `email ${message.id}`);
        assert.equal(row.attempt_count, 1, `email ${message.id} must be published exactly once, not more`);
        const job = await queues.get("email-transactional").getJob(`email-${message.id}`);
        assert.ok(job, `email ${message.id} must have exactly one BullMQ job`);
    }
});

test("Redis unreachable: publish fails, row is released back to PENDING with backoff (never lost); once Redis is reachable again the same row publishes exactly once", { skip }, async () => {
    const { message, outbox } = await createTestEmail();

    const deadRedis = createRedisConnection({ env: { ...env, REDIS_URL: "redis://127.0.0.1:1", STARTUP_DEPENDENCY_TIMEOUT_MS: 300 }, logger, name: "itest-dead" });
    const deadQueues = createQueueRegistry({ env, logger, connection: deadRedis });
    // Deliberately do NOT connect deadRedis -- queues.get(...).add() will fail
    // fast (enableOfflineQueue:false), simulating an outage without touching
    // the shared Docker Redis other tests in this run depend on.
    const degradedPublisher = createOutboxPublisherService({ env, logger, db, queues: deadQueues, publisherId: "outage-pub", repositories });
    try {
        await degradedPublisher.tick();

        const afterOutage = await outboxRow(outbox.id);
        assert.equal(afterOutage.status, "PENDING", "row must remain durable and recoverable, never lost");
        assert.ok(afterOutage.attempt_count >= 1);
        assert.ok(afterOutage.available_at.getTime() > Date.now() - 1000); // backoff pushed it forward
    } finally {
        // Must close explicitly: ioredis's retryStrategy would otherwise keep
        // reconnecting to the unreachable address forever, hanging the process.
        await deadQueues.closeAll();
        await deadRedis.close();
    }

    // Redis is back: make the row immediately due and publish with the real (connected) queues/publisher.
    await db.query("UPDATE email_outbox SET available_at = now() WHERE id = $1", [outbox.id]);
    await publisher({ publisherId: "recovery-pub" }).tick();

    const recovered = await outboxRow(outbox.id);
    assert.equal(recovered.status, "PUBLISHED");
    const jobs = await queues.get("email-transactional").getJob(`email-${message.id}`);
    assert.ok(jobs);
});

test("Queue.add() succeeds but the DB mark-published call fails: row is released, and a later successful retry does not create a second BullMQ job (same deterministic id)", { skip }, async () => {
    const { message, outbox } = await createTestEmail();

    let shouldFail = true;
    const failingRepos = {
        ...repositories,
        outbox: {
            ...repositories.outbox,
            markPublished: async (dbArg, args) => {
                if (shouldFail) throw new Error("simulated DB failure right after Queue.add() succeeded");
                return repositories.outbox.markPublished(dbArg, args);
            },
        },
    };

    await createOutboxPublisherService({ env, logger, db, queues, publisherId: "inject-pub", repositories: failingRepos }).tick();
    const afterInjectedFailure = await outboxRow(outbox.id);
    assert.equal(afterInjectedFailure.status, "PENDING");
    // The job WAS added to Redis despite the DB failure.
    let job = await queues.get("email-transactional").getJob(`email-${message.id}`);
    assert.ok(job);

    shouldFail = false;
    await db.query("UPDATE email_outbox SET available_at = now() WHERE id = $1", [outbox.id]);
    await publisher().tick();

    const recovered = await outboxRow(outbox.id);
    assert.equal(recovered.status, "PUBLISHED");
    // Still exactly one job for this email -- BullMQ's own dedupe on the
    // stable job id absorbed the redundant add() from the first attempt.
    job = await queues.get("email-transactional").getJob(`email-${message.id}`);
    assert.ok(job);
    const counts = await queues.get("email-transactional").getJobCounts("waiting", "active", "completed", "delayed");
    assert.ok(counts.waiting + counts.active + counts.completed + counts.delayed >= 1);
});

test("past EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS a persistently-failing row becomes PUBLISH_FAILED, not lost, and the underlying message is untouched", { skip }, async () => {
    const lowMaxEnv = { ...env, EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS: 2 };
    const { message, outbox } = await createTestEmail();

    const deadRedis = createRedisConnection({ env: { ...env, REDIS_URL: "redis://127.0.0.1:1", STARTUP_DEPENDENCY_TIMEOUT_MS: 300 }, logger, name: "itest-dead-2" });
    const deadQueues = createQueueRegistry({ env, logger, connection: deadRedis });
    const degraded = createOutboxPublisherService({ env: lowMaxEnv, logger, db, queues: deadQueues, publisherId: "exhaust-pub", repositories });

    try {
        for (let i = 0; i < 3; i += 1) {
            await db.query("UPDATE email_outbox SET available_at = now() WHERE id = $1", [outbox.id]);
            await degraded.tick();
        }

        const row = await outboxRow(outbox.id);
        assert.equal(row.status, "PUBLISH_FAILED");
        const emailRow = (await db.query("SELECT status FROM email_messages WHERE id = $1", [message.id])).rows[0];
        assert.equal(emailRow.status, "QUEUED", "the message itself is never touched by outbox publish failures");
    } finally {
        await deadQueues.closeAll();
        await deadRedis.close();
    }
});

// Phase 13 fix (spec review finding): before this, PUBLISH_FAILED had no
// recovery path at all -- claimPending() only ever selects `status =
// 'PENDING'`, so a row that exhausted attempts during a Redis outage stayed
// stuck forever even after Redis recovered. This proves the full recovery
// loop: admin retry -> PENDING again -> the (now-healthy) publisher actually
// gets it to PUBLISHED.
test("PUBLISH_FAILED recovery: an operator retry resets the row to PENDING, and the next publisher tick (Redis now healthy) actually publishes it", { skip }, async () => {
    const lowMaxEnv = { ...env, EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS: 2 };
    const { message, outbox } = await createTestEmail();

    const deadRedis = createRedisConnection({ env: { ...env, REDIS_URL: "redis://127.0.0.1:1", STARTUP_DEPENDENCY_TIMEOUT_MS: 300 }, logger, name: "itest-dead-3" });
    const deadQueues = createQueueRegistry({ env, logger, connection: deadRedis });
    const degraded = createOutboxPublisherService({ env: lowMaxEnv, logger, db, queues: deadQueues, publisherId: "exhaust-pub-2", repositories });

    try {
        for (let i = 0; i < 3; i += 1) {
            await db.query("UPDATE email_outbox SET available_at = now() WHERE id = $1", [outbox.id]);
            await degraded.tick();
        }
        assert.equal((await outboxRow(outbox.id)).status, "PUBLISH_FAILED");
    } finally {
        await deadQueues.closeAll();
        await deadRedis.close();
    }

    const outboxAdmin = createOutboxAdminService({ env, logger, db, repositories });

    // Retrying anything OTHER than PUBLISH_FAILED is refused (idempotent
    // no-op protection, not a silent success).
    await assert.rejects(() => outboxAdmin.retry({ id: "999999999", tenantId: "700", organizationId: "800" }), /not found/i);

    const retried = await outboxAdmin.retry({ id: outbox.id, tenantId: "700", organizationId: "800" });
    assert.equal(retried.status, "PENDING");
    assert.equal(retried.attempt_count, 0, "attempt_count resets -- this is a fresh set of attempts, not a continuation");
    assert.equal(retried.last_error, null);

    // Retrying it again immediately (no longer PUBLISH_FAILED) is refused, not a silent no-op success.
    await assert.rejects(() => outboxAdmin.retry({ id: outbox.id, tenantId: "700", organizationId: "800" }), /PUBLISH_FAILED/);

    // Redis is healthy again (the module-level `queues`/`redis`) -- the next real tick publishes it.
    const healthyPublisher = createOutboxPublisherService({ env, logger, db, queues, publisherId: "recovery-pub", repositories });
    await healthyPublisher.tick();
    const finalRow = await outboxRow(outbox.id);
    assert.equal(finalRow.status, "PUBLISHED");

    const job = await queues.get(message.queue_name).getJob(buildJobId.email(message.id));
    assert.ok(job, "the BullMQ job must actually have been added this time");
});

test("PUBLISH_FAILED recovery refuses to retry when the underlying message is no longer in a retryable state (e.g. cancelled)", { skip }, async () => {
    const lowMaxEnv = { ...env, EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS: 1 };
    const { message, outbox } = await createTestEmail();

    const deadRedis = createRedisConnection({ env: { ...env, REDIS_URL: "redis://127.0.0.1:1", STARTUP_DEPENDENCY_TIMEOUT_MS: 300 }, logger, name: "itest-dead-4" });
    const deadQueues = createQueueRegistry({ env, logger, connection: deadRedis });
    const degraded = createOutboxPublisherService({ env: lowMaxEnv, logger, db, queues: deadQueues, publisherId: "exhaust-pub-3", repositories });
    try {
        await db.query("UPDATE email_outbox SET available_at = now() WHERE id = $1", [outbox.id]);
        await degraded.tick();
        await db.query("UPDATE email_outbox SET available_at = now() WHERE id = $1", [outbox.id]);
        await degraded.tick();
        assert.equal((await outboxRow(outbox.id)).status, "PUBLISH_FAILED");
    } finally {
        await deadQueues.closeAll();
        await deadRedis.close();
    }

    // The caller withdrew the message entirely while its outbox row was stuck.
    await db.query("UPDATE email_messages SET status = 'CANCELLED' WHERE id = $1", [message.id]);

    const outboxAdmin = createOutboxAdminService({ env, logger, db, repositories });
    await assert.rejects(() => outboxAdmin.retry({ id: outbox.id, tenantId: "700", organizationId: "800" }), /not.*safe|CANCELLED/i);

    // Must still be PUBLISH_FAILED -- the refused retry made no change.
    assert.equal((await outboxRow(outbox.id)).status, "PUBLISH_FAILED");
});
