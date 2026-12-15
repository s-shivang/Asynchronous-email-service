// Pure-logic unit tests for the job processor against FAKE repositories and
// a FAKE deliveryAttemptService (call-recording stub) -- proves the state
// guards, attempt numbering and outcome dispatch without touching Postgres
// or Redis. The end-to-end pipeline against real infrastructure (including
// the actual PROCESSING-claim guard's SQL) is proven in
// tests/integration/emailWorker.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEmailWorkerService } = require("../../src/services/emailWorker.service");
const { createPhase3TestExecutor } = require("../../src/execution/phase3TestExecutor");
const { createLogger, createMemorySink } = require("../../src/logging/logger");

const EMAIL = { id: "10", tenant_id: "12", organization_id: "45", queue_name: "email-transactional", request_id: "orig-req" };
const JOB_DATA = { emailId: "10", tenantId: "12", organizationId: "45", queueName: "email-transactional", outboxId: "1" };

const buildFakeDb = () => ({
    withTransaction: async (fn) => fn({ __marker: "tx-client" }),
});

const buildFakeDeliveryAttemptService = () => {
    const calls = { success: [], retryableFailure: [], permanentFailure: [], ambiguousFailure: [] };
    return {
        calls,
        success: async (args) => {
            calls.success.push(args);
            return { status: "ACCEPTED" };
        },
        retryableFailure: async (args) => {
            calls.retryableFailure.push(args);
            return { status: "RETRY_WAIT" };
        },
        permanentFailure: async (args) => {
            calls.permanentFailure.push(args);
            return { status: "FAILED_TERMINAL" };
        },
        ambiguousFailure: async (args) => {
            calls.ambiguousFailure.push(args);
            return { status: "DELIVERY_UNKNOWN" };
        },
    };
};

const DEFAULT_RECIPIENT = { id: "1", email_id: "10", status: "PENDING", email_address: "to@example.com", normalized_email: "to@example.com", recipient_type: "TO" };

const buildRepos = ({ claimResult, findResult, recipientsResult = [DEFAULT_RECIPIENT] } = {}) => {
    const calls = { claim: [], find: [], attemptInsert: [], transitionAppend: [], recipients: [] };
    return {
        calls,
        emails: {
            claimForProcessingInScope: async (client, args) => {
                calls.claim.push(args);
                return typeof claimResult === "function" ? claimResult(args) : claimResult;
            },
            findByIdInScope: async (client, args) => {
                calls.find.push(args);
                return typeof findResult === "function" ? findResult(args) : findResult;
            },
        },
        recipients: {
            listByEmailInScope: async (client, args) => {
                calls.recipients.push(args);
                return recipientsResult;
            },
        },
        deliveryAttempts: {
            insertStarted: async (client, args) => {
                calls.attemptInsert.push(args);
                return { id: `attempt-${calls.attemptInsert.length}`, ...args };
            },
        },
        statusTransitions: {
            append: async (client, args) => {
                calls.transitionAppend.push(args);
                return args;
            },
        },
    };
};

const build = ({ resolveExecutor, ...repoOpts }) => {
    const db = buildFakeDb();
    const repos = buildRepos(repoOpts);
    const deliveryAttemptService = buildFakeDeliveryAttemptService();
    const sink = createMemorySink();
    const logger = createLogger({ sink, level: "debug" });
    const service = createEmailWorkerService({ logger, db, repositories: repos, deliveryAttemptService, workerId: "w1", resolveExecutor });
    return { service, repos, deliveryAttemptService, sink };
};

test("malformed job payload is rejected without touching PostgreSQL", async () => {
    const { service, repos } = build({ resolveExecutor: () => createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS" } }) });
    await assert.rejects(service.processJob({ id: "j1", data: { not: "valid" } }), /invalid email job payload/);
    assert.equal(repos.calls.claim.length, 0);
});

test("production default (no resolveExecutor override) leaves the message completely untouched -- feature disabled", async () => {
    const db = buildFakeDb();
    const repos = buildRepos({ claimResult: EMAIL });
    const deliveryAttemptService = buildFakeDeliveryAttemptService();
    const sink = createMemorySink();
    const logger = createLogger({ sink, level: "debug" });
    // Deliberately NOT passing resolveExecutor -- exercises the actual default.
    const service = createEmailWorkerService({ logger, db, repositories: repos, deliveryAttemptService, workerId: "w1" });

    const result = await service.processJob({ id: "j1", data: JOB_DATA });
    assert.deepEqual(result, { skipped: "execution_disabled" });
    assert.equal(repos.calls.claim.length, 0); // never even attempted to claim
    assert.ok(sink.text().includes("worker.execution_disabled"));
});

test("QUEUED email is claimable: attempt 1 reserved, PROCESSING transition recorded, executor invoked, SUCCESS dispatched", async () => {
    const executor = createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS", providerMessageId: "pm-1" } });
    const claimedRow = { ...EMAIL, status: "PROCESSING", attempt_count: 1 };
    const { service, repos, deliveryAttemptService } = build({ resolveExecutor: () => executor, claimResult: claimedRow });

    const result = await service.processJob({ id: "j1", data: JOB_DATA });
    assert.equal(result.status, "ACCEPTED");
    assert.equal(repos.calls.attemptInsert[0].attemptNo, 1);
    assert.deepEqual(repos.calls.transitionAppend[0], {
        emailId: "10", tenantId: "12", organizationId: "45", fromStatus: "QUEUED", toStatus: "PROCESSING",
        reason: "processing_started", actorType: "SYSTEM", userId: null, requestId: "orig-req", attemptNo: 1,
    });
    assert.equal(executor.calls.length, 1);
    assert.equal(executor.calls[0].attempt.attemptNo, 1);
    assert.equal(deliveryAttemptService.calls.success.length, 1);
    assert.equal(deliveryAttemptService.calls.success[0].providerMessageId, "pm-1");
});

test("RETRY_WAIT email is claimable: attempt number > 1 infers fromStatus RETRY_WAIT (not QUEUED)", async () => {
    const executor = createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS" } });
    const claimedRow = { ...EMAIL, status: "PROCESSING", attempt_count: 3 };
    const { service, repos } = build({ resolveExecutor: () => executor, claimResult: claimedRow });

    await service.processJob({ id: "j1", data: JOB_DATA });
    assert.equal(repos.calls.attemptInsert[0].attemptNo, 3);
    assert.equal(repos.calls.transitionAppend[0].fromStatus, "RETRY_WAIT");
});

for (const [status, expectedReason] of [
    ["CANCELLED", "cancelled"],
    ["FAILED_TERMINAL", "terminal"],
    ["DELIVERY_UNKNOWN", "ambiguous_already"],
    ["ACCEPTED", "final"],
    ["DELIVERED", "final"],
    ["PROCESSING", "in_progress"],
]) {
    test(`a claim race that loses because the email is already ${status} is skipped safely, not resent, no new transition`, async () => {
        const executor = createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS" } });
        const { service, repos, deliveryAttemptService } = build({
            resolveExecutor: () => executor,
            claimResult: null,
            findResult: { ...EMAIL, status },
        });
        const result = await service.processJob({ id: "j1", data: JOB_DATA });
        assert.deepEqual(result, { skipped: expectedReason });
        assert.equal(executor.calls.length, 0, "must never execute for an already-final/in-flight email");
        assert.equal(repos.calls.attemptInsert.length, 0);
        assert.equal(repos.calls.transitionAppend.length, 0);
        assert.equal(deliveryAttemptService.calls.success.length + deliveryAttemptService.calls.retryableFailure.length + deliveryAttemptService.calls.permanentFailure.length + deliveryAttemptService.calls.ambiguousFailure.length, 0);
    });
}

test("email not found in scope (defensive case) is skipped without throwing", async () => {
    const executor = createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS" } });
    const { service } = build({ resolveExecutor: () => executor, claimResult: null, findResult: null });
    const result = await service.processJob({ id: "j1", data: JOB_DATA });
    assert.deepEqual(result, { skipped: "not_found" });
});

test("duplicate delivery of the same job after it already completed does not re-execute: second call loses the claim", async () => {
    let claimed = false;
    const executor = createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS" } });
    const { service } = build({
        resolveExecutor: () => executor,
        claimResult: () => {
            if (claimed) return null; // second delivery: already PROCESSING/advanced, claim fails
            claimed = true;
            return { ...EMAIL, status: "PROCESSING", attempt_count: 1 };
        },
        findResult: { ...EMAIL, status: "ACCEPTED" }, // what the second call would read
    });

    const first = await service.processJob({ id: "j1", data: JOB_DATA });
    const second = await service.processJob({ id: "j1", data: JOB_DATA });
    assert.equal(first.status, "ACCEPTED");
    assert.deepEqual(second, { skipped: "final" });
    assert.equal(executor.calls.length, 1, "executor must run exactly once across both deliveries");
});

test("RETRYABLE_FAILURE outcome dispatches to deliveryAttemptService.retryableFailure with the classified error", async () => {
    const executor = createPhase3TestExecutor({ outcomes: { outcome: "RETRYABLE_FAILURE", error: { code: "ETIMEDOUT", message: "timed out" } } });
    const claimedRow = { ...EMAIL, status: "PROCESSING", attempt_count: 1 };
    const { service, deliveryAttemptService } = build({ resolveExecutor: () => executor, claimResult: claimedRow });
    const result = await service.processJob({ id: "j1", data: JOB_DATA });
    assert.equal(result.status, "RETRY_WAIT");
    assert.equal(deliveryAttemptService.calls.retryableFailure.length, 1);
    assert.equal(deliveryAttemptService.calls.retryableFailure[0].error.code, "ETIMEDOUT");
});

test("PERMANENT_FAILURE outcome dispatches to deliveryAttemptService.permanentFailure", async () => {
    const executor = createPhase3TestExecutor({ outcomes: { outcome: "PERMANENT_FAILURE", error: { type: "INVALID_RECIPIENT", message: "no such mailbox" } } });
    const claimedRow = { ...EMAIL, status: "PROCESSING", attempt_count: 1 };
    const { service, deliveryAttemptService } = build({ resolveExecutor: () => executor, claimResult: claimedRow });
    const result = await service.processJob({ id: "j1", data: JOB_DATA });
    assert.equal(result.status, "FAILED_TERMINAL");
    assert.equal(deliveryAttemptService.calls.permanentFailure[0].error.type, "INVALID_RECIPIENT");
});

test("AMBIGUOUS outcome dispatches to deliveryAttemptService.ambiguousFailure and is never auto-retried", async () => {
    const executor = createPhase3TestExecutor({ outcomes: { outcome: "AMBIGUOUS", error: { message: "connection dropped" } } });
    const claimedRow = { ...EMAIL, status: "PROCESSING", attempt_count: 1 };
    const { service, deliveryAttemptService } = build({ resolveExecutor: () => executor, claimResult: claimedRow });
    const result = await service.processJob({ id: "j1", data: JOB_DATA });
    assert.equal(result.status, "DELIVERY_UNKNOWN");
    assert.equal(deliveryAttemptService.calls.ambiguousFailure.length, 1);
    assert.equal(deliveryAttemptService.calls.retryableFailure.length, 0);
});

test("a throwing executor is treated as AMBIGUOUS, never RETRYABLE (cannot risk a duplicate real send)", async () => {
    const executor = { execute: async () => { throw new Error("unexpected crash mid-send"); } };
    const claimedRow = { ...EMAIL, status: "PROCESSING", attempt_count: 1 };
    const { service, deliveryAttemptService } = build({ resolveExecutor: () => executor, claimResult: claimedRow });
    const result = await service.processJob({ id: "j1", data: JOB_DATA });
    assert.equal(result.status, "DELIVERY_UNKNOWN");
    assert.equal(deliveryAttemptService.calls.ambiguousFailure.length, 1);
    assert.equal(deliveryAttemptService.calls.retryableFailure.length, 0);
});

test("a malformed executor outcome is treated as AMBIGUOUS rather than crashing the job", async () => {
    const executor = { execute: async () => ({ outcome: "SOMETHING_UNKNOWN" }) };
    const claimedRow = { ...EMAIL, status: "PROCESSING", attempt_count: 1 };
    const { service, deliveryAttemptService } = build({ resolveExecutor: () => executor, claimResult: claimedRow });
    const result = await service.processJob({ id: "j1", data: JOB_DATA });
    assert.equal(result.status, "DELIVERY_UNKNOWN");
    assert.equal(deliveryAttemptService.calls.ambiguousFailure.length, 1);
});

test("resolveExecutor returning a malformed object throws clearly instead of failing deep inside the pipeline", async () => {
    const { service } = build({ resolveExecutor: () => ({ notExecute: true }), claimResult: { ...EMAIL, status: "PROCESSING", attempt_count: 1 } });
    await assert.rejects(service.processJob({ id: "j1", data: JOB_DATA }), /does not satisfy the EmailExecutor interface/);
});
