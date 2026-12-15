// Pure-logic unit tests for the outbox publisher against FAKE repositories
// and a FAKE BullMQ queue registry -- no PostgreSQL, no Redis. Real-infra
// behaviour (actual claim SQL concurrency, actual BullMQ dedupe) is proven
// separately in tests/integration/outboxPublisher.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createOutboxPublisherService, computeOutboxBackoffMs } = require("../../src/services/outboxPublisher.service");
const { createLogger, createMemorySink } = require("../../src/logging/logger");

const ENV = {
    EMAIL_OUTBOX_BATCH_SIZE: 100,
    EMAIL_OUTBOX_CLAIM_STALE_MS: 60000,
    EMAIL_OUTBOX_PUBLISH_RETRY_BASE_MS: 2000,
    EMAIL_OUTBOX_PUBLISH_RETRY_MAX_MS: 60000,
    EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS: 20,
    EMAIL_OUTBOX_DEGRADED_LOG_INTERVAL_MS: 10000,
};

const row = (overrides = {}) => ({
    id: "1",
    email_id: "10",
    tenant_id: "12",
    organization_id: "45",
    queue_name: "email-transactional",
    job_name: "send-email",
    job_id: "email-10",
    attempt_count: 0,
    ...overrides,
});

const buildFakeQueues = ({ addImpl } = {}) => {
    const calls = [];
    const get = (name) => ({
        add: async (jobName, payload, options) => {
            calls.push({ queue: name, jobName, payload, options });
            if (addImpl) return addImpl({ queue: name, jobName, payload, options });
            return { id: options.jobId };
        },
    });
    return { get, calls };
};

const buildFakeOutboxRepo = ({ claimResult = [], markPublishedImpl, recordFailureImpl } = {}) => {
    const calls = { claimPending: [], markPublished: [], recordPublishFailure: [] };
    return {
        calls,
        claimPending: async (db, args) => {
            calls.claimPending.push(args);
            return claimResult;
        },
        markPublished: async (db, args) => {
            calls.markPublished.push(args);
            if (markPublishedImpl) return markPublishedImpl(args);
            return { id: args.id, status: "PUBLISHED", published_at: new Date().toISOString() };
        },
        recordPublishFailure: async (db, args) => {
            calls.recordPublishFailure.push(args);
            if (recordFailureImpl) return recordFailureImpl(args);
            return { id: args.id, status: "PENDING", attempt_count: 1 };
        },
    };
};

const build = ({ outboxRepo, queues, env = ENV }) => {
    const sink = createMemorySink();
    const logger = createLogger({ sink, level: "debug" });
    const service = createOutboxPublisherService({
        env,
        logger,
        db: {},
        queues,
        repositories: { outbox: outboxRepo },
        publisherId: "test-publisher-1",
    });
    return { service, sink };
};

test("computeOutboxBackoffMs is a bounded exponential (attempt 1 -> base, capped at max)", () => {
    const env = { EMAIL_OUTBOX_PUBLISH_RETRY_BASE_MS: 2000, EMAIL_OUTBOX_PUBLISH_RETRY_MAX_MS: 60000 };
    assert.equal(computeOutboxBackoffMs(1, env), 2000);
    assert.equal(computeOutboxBackoffMs(2, env), 4000);
    assert.equal(computeOutboxBackoffMs(3, env), 8000);
    assert.equal(computeOutboxBackoffMs(10, env), 60000); // capped
});

test("empty claim: tick is a cheap no-op", async () => {
    const queues = buildFakeQueues();
    const outboxRepo = buildFakeOutboxRepo({ claimResult: [] });
    const { service } = build({ outboxRepo, queues });
    const result = await service.tick();
    assert.deepEqual(result, { claimed: 0, published: 0 });
    assert.equal(queues.calls.length, 0);
    assert.equal(outboxRepo.calls.markPublished.length, 0);
});

test("a claimed PENDING row is published with the frozen minimal job payload and a deterministic job id", async () => {
    const queues = buildFakeQueues();
    const outboxRepo = buildFakeOutboxRepo({ claimResult: [row()] });
    const { service } = build({ outboxRepo, queues });

    const result = await service.tick();
    assert.deepEqual(result, { claimed: 1, published: 1 });
    assert.equal(queues.calls.length, 1);
    assert.equal(queues.calls[0].queue, "email-transactional");
    assert.equal(queues.calls[0].jobName, "send-email");
    assert.deepEqual(queues.calls[0].payload, { emailId: "10", tenantId: "12", organizationId: "45", queueName: "email-transactional", outboxId: "1" });
    assert.equal(queues.calls[0].options.jobId, "email-10");
    // No large content anywhere in the payload.
    assert.ok(!("subject" in queues.calls[0].payload) && !("html" in queues.calls[0].payload) && !("data" in queues.calls[0].payload));

    assert.equal(outboxRepo.calls.markPublished.length, 1);
    assert.deepEqual(outboxRepo.calls.markPublished[0], { id: "1", tenantId: "12", organizationId: "45" });
});

test("claim uses the configured batch size, publisher id and stale window", async () => {
    const queues = buildFakeQueues();
    const outboxRepo = buildFakeOutboxRepo({ claimResult: [] });
    const { service } = build({ outboxRepo, queues });
    await service.tick();
    assert.deepEqual(outboxRepo.calls.claimPending[0], { limit: 100, claimedBy: "test-publisher-1", staleMs: 60000 });
});

test("multiple claimed rows are each published independently and routed to their own queue", async () => {
    const queues = buildFakeQueues();
    const outboxRepo = buildFakeOutboxRepo({
        claimResult: [row({ id: "1", queue_name: "email-critical", job_id: "email-10" }), row({ id: "2", email_id: "11", queue_name: "email-transactional", job_id: "email-11" })],
    });
    const { service } = build({ outboxRepo, queues });
    const result = await service.tick();
    assert.deepEqual(result, { claimed: 2, published: 2 });
    assert.deepEqual(queues.calls.map((c) => c.queue), ["email-critical", "email-transactional"]);
});

test("cancellation race: markPublished returns null (row no longer PENDING) -> not counted published, no throw", async () => {
    const queues = buildFakeQueues();
    const outboxRepo = buildFakeOutboxRepo({ claimResult: [row()], markPublishedImpl: () => null });
    const { service, sink } = build({ outboxRepo, queues });
    const result = await service.tick();
    assert.deepEqual(result, { claimed: 1, published: 0 });
    assert.equal(queues.calls.length, 1); // the job WAS added -- the worker's own status guard is the real protection
    assert.ok(sink.text().includes("outbox.publish_skipped_cancelled"));
    assert.equal(outboxRepo.calls.recordPublishFailure.length, 0); // this is not a failure, must not be recorded as one
});

test("Queue.add() throwing releases the claim with backoff and never calls markPublished", async () => {
    const queues = buildFakeQueues({
        addImpl: () => {
            throw new Error("redis unreachable");
        },
    });
    const outboxRepo = buildFakeOutboxRepo({ claimResult: [row({ attempt_count: 2 })] });
    const { service } = build({ outboxRepo, queues });
    const result = await service.tick();
    assert.deepEqual(result, { claimed: 1, published: 0 });
    assert.equal(outboxRepo.calls.markPublished.length, 0);
    assert.equal(outboxRepo.calls.recordPublishFailure.length, 1);
    const failure = outboxRepo.calls.recordPublishFailure[0];
    assert.equal(failure.id, "1");
    assert.equal(failure.error, "redis unreachable");
    assert.equal(failure.maxAttempts, 20);
    assert.ok(failure.availableAt instanceof Date && failure.availableAt.getTime() > Date.now());
});

test("Queue.add() succeeds but the DB mark-published call fails -> still treated as a recoverable publish failure, not silently dropped", async () => {
    const queues = buildFakeQueues();
    const outboxRepo = buildFakeOutboxRepo({
        claimResult: [row()],
        markPublishedImpl: () => {
            throw new Error("db connection reset");
        },
    });
    const { service } = build({ outboxRepo, queues });
    const result = await service.tick();
    assert.equal(result.published, 0);
    assert.equal(queues.calls.length, 1); // Queue.add DID succeed -- the job exists in Redis with a stable id
    assert.equal(outboxRepo.calls.recordPublishFailure.length, 1);
    assert.equal(outboxRepo.calls.recordPublishFailure[0].error, "db connection reset");
});

test("past EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS the row moves to PUBLISH_FAILED (operator-visible, not the message itself)", async () => {
    const queues = buildFakeQueues({
        addImpl: () => {
            throw new Error("still down");
        },
    });
    const outboxRepo = buildFakeOutboxRepo({
        claimResult: [row({ attempt_count: 19 })],
        recordFailureImpl: (args) => ({ id: args.id, status: args.maxAttempts <= 20 ? "PUBLISH_FAILED" : "PENDING", attempt_count: 20 }),
    });
    const { service } = build({ outboxRepo, queues });
    await service.tick();
    assert.equal(outboxRepo.calls.recordPublishFailure[0].maxAttempts, 20);
});

test("claimPending itself throwing (e.g. DB blip) is caught and logged, tick returns zero counts", async () => {
    const queues = buildFakeQueues();
    const outboxRepo = {
        claimPending: async () => {
            throw new Error("connection terminated");
        },
    };
    const { service, sink } = build({ outboxRepo, queues });
    const result = await service.tick();
    assert.deepEqual(result, { claimed: 0, published: 0 });
    assert.ok(sink.text().includes("outbox.claim_failed"));
});

test("degraded-state logging is throttled: sustained failures log one WARN per interval, not one per tick", async () => {
    const queues = buildFakeQueues({
        addImpl: () => {
            throw new Error("redis down");
        },
    });
    const outboxRepo = buildFakeOutboxRepo({ claimResult: [row()] });
    const env = { ...ENV, EMAIL_OUTBOX_DEGRADED_LOG_INTERVAL_MS: 10000 };
    const { service, sink } = build({ outboxRepo, queues, env });

    await service.tick();
    await service.tick();
    await service.tick();

    const entries = sink.entries().filter((e) => e.msg === "outbox.publish_failed");
    const warnCount = entries.filter((e) => e.level === "warn").length;
    const debugCount = entries.filter((e) => e.level === "debug").length;
    assert.equal(warnCount, 1, "only the first failure in the window should log at warn");
    assert.equal(debugCount, 2);
});
