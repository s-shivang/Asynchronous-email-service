const test = require("node:test");
const assert = require("node:assert/strict");
const { createReconciliationService } = require("../../src/services/reconciliation.service");

const env = { EMAIL_PROCESSING_STALE_MS: 300000 };
const logger = { info: () => {}, warn: () => {}, error: () => {} };

const email = (overrides = {}) => ({ id: "1", tenant_id: "10", organization_id: "20", queue_name: "email-transactional", request_id: "req-1", submission_started_at: null, ...overrides });

test("Case A: stale PROCESSING with NO submission marker -> treated as a normal retryable failure (safe to retry)", async () => {
    const calls = [];
    const deliveryAttemptService = {
        retryableFailure: async (args) => { calls.push(["retryableFailure", args]); },
        ambiguousFailure: async (args) => { calls.push(["ambiguousFailure", args]); },
    };
    const repositories = {
        emails: { findStaleProcessing: async () => [email()], findProviderDisabledBacklog: async () => [] },
        deliveryAttempts: { findLatestIncompleteByEmailInScope: async () => ({ id: "att-1", attempt_no: 1 }) },
        outbox: { insertPending: async () => ({}) },
    };
    const service = createReconciliationService({ env, logger, db: {}, repositories, deliveryAttemptService });
    const result = await service.tick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "retryableFailure");
    assert.equal(calls[0][1].error.code, "RECONCILIATION_STALE_NO_SUBMISSION");
    assert.equal(result.actions[0].action, "retried");
});

test("Case B: stale PROCESSING WITH a submission marker -> DELIVERY_UNKNOWN, never auto-resent", async () => {
    const calls = [];
    const deliveryAttemptService = {
        retryableFailure: async (args) => { calls.push(["retryableFailure", args]); },
        ambiguousFailure: async (args) => { calls.push(["ambiguousFailure", args]); },
    };
    const repositories = {
        emails: { findStaleProcessing: async () => [email({ submission_started_at: new Date().toISOString() })], findProviderDisabledBacklog: async () => [] },
        deliveryAttempts: { findLatestIncompleteByEmailInScope: async () => ({ id: "att-1", attempt_no: 1 }) },
        outbox: { insertPending: async () => ({}) },
    };
    const service = createReconciliationService({ env, logger, db: {}, repositories, deliveryAttemptService });
    const result = await service.tick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "ambiguousFailure");
    assert.equal(result.actions[0].action, "delivery_unknown");
});

test("Case C: nothing stale -> findStaleProcessing's own staleness predicate means no rows are scanned, no action taken", async () => {
    let scannedArgs;
    const deliveryAttemptService = { retryableFailure: async () => {}, ambiguousFailure: async () => {} };
    const repositories = {
        emails: {
            findStaleProcessing: async (db, args) => {
                scannedArgs = args;
                return []; // the repository itself excludes fresh PROCESSING rows via updated_at < staleBeforeIso
            },
            findProviderDisabledBacklog: async () => [],
        },
        deliveryAttempts: { findLatestIncompleteByEmailInScope: async () => null },
        outbox: { insertPending: async () => ({}) },
    };
    const service = createReconciliationService({ env, logger, db: {}, repositories, deliveryAttemptService });
    const result = await service.tick();
    assert.equal(result.scanned, 0);
    assert.deepEqual(result.actions, []);
    assert.ok(scannedArgs.staleBeforeIso);
});

test("Case D: a row already resolved by a live worker between scan and reconcile is a safe no-op (guarded inside deliveryAttemptService, not here)", async () => {
    // reconciliation always calls deliveryAttemptService for a row it found
    // PROCESSING at scan time; deliveryAttemptService's own UPDATE ... WHERE
    // status = 'PROCESSING' guard (exercised in its own test suite) is what
    // makes a concurrent finish safe -- here we assert reconciliation does
    // not throw or double-act when that guard reports "no longer PROCESSING"
    // by returning normally (matching the real service's no-op contract).
    const deliveryAttemptService = {
        retryableFailure: async () => ({ status: "RETRY_WAIT" }),
        ambiguousFailure: async () => ({ status: "DELIVERY_UNKNOWN" }),
    };
    const repositories = {
        emails: { findStaleProcessing: async () => [email()], findProviderDisabledBacklog: async () => [] },
        deliveryAttempts: { findLatestIncompleteByEmailInScope: async () => ({ id: "att-1", attempt_no: 1 }) },
        outbox: { insertPending: async () => ({}) },
    };
    const service = createReconciliationService({ env, logger, db: {}, repositories, deliveryAttemptService });
    await assert.doesNotReject(() => service.tick());
});

test("a row with no incomplete attempt at all is skipped, not crashed on", async () => {
    const repositories = {
        emails: { findStaleProcessing: async () => [email()], findProviderDisabledBacklog: async () => [] },
        deliveryAttempts: { findLatestIncompleteByEmailInScope: async () => null },
        outbox: { insertPending: async () => ({}) },
    };
    const service = createReconciliationService({ env, logger, db: {}, repositories, deliveryAttemptService: {} });
    const result = await service.tick();
    assert.equal(result.actions[0].action, "skipped_no_attempt");
});

test("an error reconciling one row is logged and does not stop the rest of the batch", async () => {
    const rows = [email({ id: "1" }), email({ id: "2" })];
    const acted = [];
    const deliveryAttemptService = {
        retryableFailure: async ({ email: e }) => {
            if (e.id === "1") throw new Error("boom");
            acted.push(e.id);
        },
        ambiguousFailure: async () => {},
    };
    const repositories = {
        emails: { findStaleProcessing: async () => rows, findProviderDisabledBacklog: async () => [] },
        deliveryAttempts: { findLatestIncompleteByEmailInScope: async () => ({ id: "att-1", attempt_no: 1 }) },
        outbox: { insertPending: async () => ({}) },
    };
    const service = createReconciliationService({ env, logger, db: {}, repositories, deliveryAttemptService });
    await assert.doesNotReject(() => service.tick());
    assert.deepEqual(acted, ["2"]);
});

test("Phase 3 backlog recovery: an orphaned QUEUED/attempt_count=0/PUBLISHED-outbox message gets a fresh PENDING outbox row under a new job id", async () => {
    let insertedArgs;
    const repositories = {
        emails: { findStaleProcessing: async () => [], findProviderDisabledBacklog: async () => [email({ status: "QUEUED" })] },
        deliveryAttempts: { findLatestIncompleteByEmailInScope: async () => null },
        outbox: { insertPending: async (db, args) => { insertedArgs = args; return {}; } },
    };
    const service = createReconciliationService({ env, logger, db: {}, repositories, deliveryAttemptService: {} });
    const result = await service.tick();
    assert.equal(result.backlog.actions[0].action, "backlog_requeued");
    assert.match(insertedArgs.jobId, /^email-1-backlog-/);
    assert.notEqual(insertedArgs.jobId, "email-1"); // never reuses the original (possibly stale-in-Redis) job id
});
