// Pure-logic unit tests for deliveryAttempt.service against FAKE
// repositories, with a pass-through db.withTransaction (same style as
// Phase 2's emailAcceptance/emailCancellation rollback tests). Proves: which
// repo calls happen, in what order, inside exactly one transaction per
// outcome, and that a mid-transaction failure propagates without silently
// completing later steps. Real atomicity against Postgres is proven in
// tests/integration/emailWorker.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDeliveryAttemptService } = require("../../src/services/deliveryAttempt.service");
const { createLogger, createMemorySink } = require("../../src/logging/logger");

const ENV = { EMAIL_RETRY_MAX_ATTEMPTS: 6, EMAIL_RETRY_BASE_DELAY_MS: 30000, EMAIL_RETRY_MAX_DELAY_MS: 7200000, EMAIL_RETRY_JITTER_MS: 0 };
const EMAIL = { id: "10", tenant_id: "12", organization_id: "45", queue_name: "email-transactional", priority: "transactional" };

const buildFakeDb = () => {
    const transactions = [];
    return {
        transactions,
        withTransaction: async (fn) => {
            const calls = [];
            transactions.push(calls);
            const client = { __marker: "tx-client" };
            return fn(client, calls);
        },
    };
};

const buildRepos = (overrides = {}) => {
    const calls = { deliveryAttempts: [], emails: [], statusTransitions: [], outbox: [], dlq: [], recipients: [] };
    const repos = {
        deliveryAttempts: {
            complete: async (client, args) => {
                calls.deliveryAttempts.push(args);
                return { id: args.id, ...args };
            },
        },
        emails: {
            markAcceptedInScope: async (client, args) => {
                calls.emails.push({ op: "accepted", ...args });
                return { ...EMAIL, status: "ACCEPTED" };
            },
            markRetryWaitInScope: async (client, args) => {
                calls.emails.push({ op: "retry_wait", ...args });
                return { ...EMAIL, status: "RETRY_WAIT" };
            },
            markFailedTerminalInScope: async (client, args) => {
                calls.emails.push({ op: "failed_terminal", ...args });
                return { ...EMAIL, status: "FAILED_TERMINAL" };
            },
            markDeliveryUnknownInScope: async (client, args) => {
                calls.emails.push({ op: "delivery_unknown", ...args });
                return { ...EMAIL, status: "DELIVERY_UNKNOWN" };
            },
        },
        recipients: {
            markAcceptedByEmailInScope: async (client, args) => {
                calls.recipients.push({ op: "accepted_all", ...args });
                return 1;
            },
            markAcceptedByAddressesInScope: async (client, args) => {
                calls.recipients.push({ op: "accepted_addresses", ...args });
                return args.normalizedEmails.length;
            },
            markFailedByAddressesInScope: async (client, args) => {
                calls.recipients.push({ op: "failed_addresses", ...args });
                return args.normalizedEmails.length;
            },
        },
        statusTransitions: {
            append: async (client, args) => {
                calls.statusTransitions.push(args);
                return { id: String(calls.statusTransitions.length), ...args };
            },
        },
        outbox: {
            insertPending: async (client, args) => {
                calls.outbox.push(args);
                return { id: "outbox-retry-1", ...args };
            },
        },
        dlq: {
            create: async (client, args) => {
                calls.dlq.push({ op: "create", ...args });
                return { id: "dlq-1", ...args };
            },
            resolveRedrivenByEmailInScope: async (client, args) => {
                calls.dlq.push({ op: "resolve_redriven", ...args });
                return 0;
            },
        },
    };
    for (const [name, methods] of Object.entries(overrides)) {
        repos[name] = { ...repos[name], ...methods };
    }
    return { repos, calls };
};

const build = (overrides = {}) => {
    const db = buildFakeDb();
    const { repos, calls } = buildRepos(overrides);
    const sink = createMemorySink();
    const logger = createLogger({ sink, level: "debug" });
    const service = createDeliveryAttemptService({ env: ENV, logger, db, repositories: repos });
    return { service, db, calls, sink };
};

test("success: completes the attempt, moves email to ACCEPTED, advances recipients, appends one transition -- one transaction", async () => {
    const { service, db, calls } = build();
    const result = await service.success({ attemptId: "att-1", attemptNo: 1, email: EMAIL, requestId: "req-1", workerId: "w1", providerMessageId: "pm-1" });
    assert.equal(result.status, "ACCEPTED");
    assert.equal(db.transactions.length, 1);
    assert.equal(calls.deliveryAttempts[0].result, "SUCCESS");
    assert.equal(calls.emails[0].op, "accepted");
    assert.equal(calls.emails[0].providerMessageId, "pm-1");
    assert.equal(calls.recipients.length, 1);
    assert.deepEqual(calls.statusTransitions[0], {
        emailId: "10", tenantId: "12", organizationId: "45", fromStatus: "PROCESSING", toStatus: "ACCEPTED",
        reason: "provider_accepted", actorType: "SYSTEM", userId: null, requestId: "req-1", attemptNo: 1,
    });
    assert.equal(calls.outbox.length, 0);
    // Phase 6: success() also resolves any REDRIVEN DLQ entry for this
    // email (a safe no-op here, since this email was never in the DLQ).
    assert.deepEqual(calls.dlq, [{ op: "resolve_redriven", emailId: "10", tenantId: "12", organizationId: "45" }]);
});

test("retryable failure (not yet exhausted): RETRY_WAIT, next_retry_at set, a NEW outbox row with a distinct retry job id", async () => {
    const { service, calls } = build();
    const before = Date.now();
    const result = await service.retryableFailure({ attemptId: "att-1", attemptNo: 1, email: EMAIL, requestId: "req-1", workerId: "w1", error: { code: "ETIMEDOUT", message: "timed out" } });
    assert.equal(result.status, "RETRY_WAIT");
    assert.equal(calls.deliveryAttempts[0].result, "RETRYABLE_FAILURE");
    assert.equal(calls.deliveryAttempts[0].retryable, true);
    assert.equal(calls.emails[0].op, "retry_wait");
    assert.ok(calls.emails[0].nextRetryAt.getTime() >= before + 30000);
    assert.equal(calls.statusTransitions[0].toStatus, "RETRY_WAIT");
    assert.equal(calls.outbox.length, 1);
    assert.equal(calls.outbox[0].jobId, "email-10-retry-2");
    assert.equal(calls.outbox[0].queueName, "email-transactional");
    assert.equal(calls.outbox[0].payload.attempt_no, 2);
    assert.equal(calls.dlq.length, 0);
});

test("retry delay follows the approved schedule for each attempt number", async () => {
    const cases = [
        [1, 30000],
        [2, 120000],
        [3, 600000],
        [4, 1800000],
        [5, 7200000],
    ];
    for (const [attemptNo, expectedDelay] of cases) {
        const { service, calls } = build();
        const before = Date.now();
        await service.retryableFailure({ attemptId: "a", attemptNo, email: EMAIL, requestId: "r", workerId: "w", error: { message: "x" } });
        const scheduled = calls.emails[0].nextRetryAt.getTime();
        assert.ok(scheduled >= before + expectedDelay && scheduled < before + expectedDelay + 5000, `attempt ${attemptNo}`);
    }
});

test("retryable failure exhausting the budget (attempt === maxAttempts) finalizes as terminal, but keeps the attempt's own result honest (RETRYABLE_FAILURE, not reclassified)", async () => {
    const { service, calls } = build();
    const result = await service.retryableFailure({ attemptId: "att-6", attemptNo: 6, email: EMAIL, requestId: "req-1", workerId: "w1", error: { code: "ETIMEDOUT", message: "still timing out" } });
    assert.equal(result.status, "FAILED_TERMINAL");
    assert.equal(calls.deliveryAttempts[0].result, "RETRYABLE_FAILURE");
    assert.equal(calls.deliveryAttempts[0].errorClass, "RETRYABLE");
    assert.equal(calls.deliveryAttempts[0].retryable, false); // no further retry, even though the error type was retryable
    assert.equal(calls.emails[0].op, "failed_terminal");
    assert.equal(calls.statusTransitions[0].reason, "retry_budget_exhausted");
    assert.equal(calls.outbox.length, 0); // no more retries scheduled
    assert.equal(calls.dlq.length, 1);
    assert.equal(calls.dlq[0].terminalReason, "retry_budget_exhausted");
    assert.equal(calls.dlq[0].attemptCount, 6);
});

test("permanent failure: FAILED_TERMINAL + exactly one DLQ entry, atomic (one transaction)", async () => {
    const { service, db, calls } = build();
    const result = await service.permanentFailure({ attemptId: "att-1", attemptNo: 1, email: EMAIL, requestId: "req-1", workerId: "w1", error: { type: "INVALID_RECIPIENT", message: "mailbox does not exist" } });
    assert.equal(result.status, "FAILED_TERMINAL");
    assert.equal(db.transactions.length, 1);
    assert.equal(calls.deliveryAttempts[0].result, "PERMANENT_FAILURE");
    assert.equal(calls.deliveryAttempts[0].errorClass, "PERMANENT");
    assert.equal(calls.emails[0].op, "failed_terminal");
    assert.equal(calls.statusTransitions[0].toStatus, "FAILED_TERMINAL");
    assert.equal(calls.dlq.length, 1);
    assert.equal(calls.dlq[0].terminalReason, "INVALID_RECIPIENT");
    assert.equal(calls.dlq[0].emailId, "10");
    assert.equal(calls.dlq[0].tenantId, "12");
    assert.equal(calls.dlq[0].actorType, "SYSTEM");
    assert.equal(calls.outbox.length, 0); // permanent failures never retry
});

test("ambiguous failure: DELIVERY_UNKNOWN, no retry outbox row, no DLQ entry", async () => {
    const { service, calls } = build();
    const result = await service.ambiguousFailure({ attemptId: "att-1", attemptNo: 1, email: EMAIL, requestId: "req-1", workerId: "w1", error: { message: "connection dropped after DATA" }, providerResponseReference: "ref-xyz" });
    assert.equal(result.status, "DELIVERY_UNKNOWN");
    assert.equal(calls.deliveryAttempts[0].result, "AMBIGUOUS");
    assert.equal(calls.deliveryAttempts[0].providerResponseReference, "ref-xyz");
    assert.equal(calls.emails[0].op, "delivery_unknown");
    assert.equal(calls.statusTransitions[0].toStatus, "DELIVERY_UNKNOWN");
    assert.equal(calls.statusTransitions[0].reason, "ambiguous_failure");
    assert.equal(calls.outbox.length, 0);
    assert.equal(calls.dlq.length, 0);
});

test("provider response reference is truncated, never a raw multi-KB payload", async () => {
    const { service, calls } = build();
    const huge = "x".repeat(5000);
    await service.success({ attemptId: "att-1", attemptNo: 1, email: EMAIL, requestId: "r", workerId: "w", providerResponseReference: huge });
    assert.ok(calls.deliveryAttempts[0].providerResponseReference.length <= 500);
});

test("rollback: a failure mid-transaction (e.g. the email guard update finds a stale row) propagates without completing later steps", async () => {
    const { service, calls } = build({
        emails: {
            markAcceptedInScope: async () => null, // simulates "no longer PROCESSING" guard failing
        },
    });
    await assert.rejects(
        service.success({ attemptId: "att-1", attemptNo: 1, email: EMAIL, requestId: "req-1", workerId: "w1" }),
        /no longer PROCESSING/
    );
    assert.equal(calls.deliveryAttempts.length, 1); // attempt completion DID run (it's first in the transaction)...
    assert.equal(calls.recipients.length, 0); // ...but nothing after the failing guard ran
    assert.equal(calls.statusTransitions.length, 0);
});

test("rollback: DLQ insert failing during a permanent-failure transaction prevents an inconsistent FAILED_TERMINAL-with-no-DLQ state from being reported", async () => {
    const { service, calls } = build({
        dlq: {
            create: async () => {
                throw new Error("dlq insert failed");
            },
        },
    });
    await assert.rejects(
        service.permanentFailure({ attemptId: "att-1", attemptNo: 1, email: EMAIL, requestId: "req-1", workerId: "w1", error: { message: "x" } }),
        /dlq insert failed/
    );
    // The caller (worker service / test) knows this failed -- callers must
    // not treat this as terminal-with-DLQ when the promise rejected. This
    // test's fake db is a pass-through (no real rollback), so the point
    // proven here is that the function does NOT swallow the error and
    // return a success-shaped result.
    assert.equal(calls.emails[0].op, "failed_terminal"); // ran before the failing DLQ insert
});

// ---------------------------------------------------------------------------
// Phase 4: provider/providerConfigId threading, partial recipient
// acceptance, and the PERMANENT/POLICY error_class distinction.
// ---------------------------------------------------------------------------

test("success() threads provider/providerConfigId into both the attempt row and email_messages.provider", async () => {
    const { service, calls } = build();
    await service.success({ attemptId: "att-1", attemptNo: 1, email: EMAIL, requestId: "req-1", workerId: "w1", providerMessageId: "pm-1", provider: "SMTP", providerConfigId: "55" });
    assert.equal(calls.deliveryAttempts[0].provider, "SMTP");
    assert.equal(calls.deliveryAttempts[0].providerConfigId, "55");
    assert.equal(calls.emails[0].provider, "SMTP");
});

test("success() with recipientOutcome marks accepted/rejected addresses individually instead of blanket-accepting every recipient", async () => {
    const { service, calls } = build();
    await service.success({
        attemptId: "att-1",
        attemptNo: 1,
        email: EMAIL,
        requestId: "req-1",
        workerId: "w1",
        providerMessageId: "pm-1",
        recipientOutcome: { accepted: [{ email: "ok@example.com" }], rejected: [{ email: "bad@example.com", reason: "no such user" }] },
    });
    assert.equal(calls.recipients.length, 2);
    const accepted = calls.recipients.find((r) => r.op === "accepted_addresses");
    const failed = calls.recipients.find((r) => r.op === "failed_addresses");
    assert.deepEqual(accepted.normalizedEmails, ["ok@example.com"]);
    assert.deepEqual(failed.normalizedEmails, ["bad@example.com"]);
    // Message itself still reaches ACCEPTED -- some recipients DID get
    // through, and "accepted" is never conflated with "delivered".
    assert.equal(calls.emails[0].op, "accepted");
});

test("permanentFailure() with a POLICY-type error (e.g. UNAUTHORIZED_RAW_SEND) records error_class POLICY, distinct from PERMANENT", async () => {
    const { service, calls } = build();
    await service.permanentFailure({ attemptId: "att-1", attemptNo: 1, email: EMAIL, requestId: "req-1", workerId: "w1", error: { type: "UNAUTHORIZED_RAW_SEND", message: "not allowed" } });
    assert.equal(calls.deliveryAttempts[0].errorClass, "POLICY");
});

test("permanentFailure() with an ordinary PERMANENT type (e.g. INVALID_RECIPIENT) still records error_class PERMANENT", async () => {
    const { service, calls } = build();
    await service.permanentFailure({ attemptId: "att-1", attemptNo: 1, email: EMAIL, requestId: "req-1", workerId: "w1", error: { type: "INVALID_RECIPIENT", message: "no such user" } });
    assert.equal(calls.deliveryAttempts[0].errorClass, "PERMANENT");
});
