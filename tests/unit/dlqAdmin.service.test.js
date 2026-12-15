// Pure-logic unit tests for dlqAdmin.service.js against FAKE repositories,
// same style as deliveryAttempt.service.test.js: a pass-through
// db.withTransaction, fake repos that record calls. Proves eligibility
// rules, the transaction shape, and that redrive NEVER calls a queue
// directly (it only ever calls repositories.outbox.insertPending). Real
// atomicity/concurrency against Postgres is proven in
// tests/integration/dlqRedrive.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDlqAdminService } = require("../../src/services/dlqAdmin.service");
const { AppError } = require("../../src/errors/AppError");
const { createLogger, createMemorySink } = require("../../src/logging/logger");

const ENV = { EMAIL_DLQ_MAX_REDRIVES: 3, EMAIL_ADMIN_LIST_DEFAULT_LIMIT: 50, EMAIL_ADMIN_LIST_MAX_LIMIT: 200 };
const SCOPE = { tenantId: "12", organizationId: "45" };

const DLQ_ENTRY = { id: "1", tenant_id: "12", organization_id: "45", email_id: "10", status: "OPEN", redrive_count: 0 };
const RAW_TERMINAL_EMAIL = { id: "10", tenant_id: "12", organization_id: "45", status: "FAILED_TERMINAL", content_mode: "RAW", attempt_count: 6, queue_name: "email-transactional", priority: "transactional", last_error_code: "ETIMEDOUT", last_error_message: "timed out" };

const buildFakeDb = () => ({
    withTransaction: async (fn) => fn({ __marker: "tx-client" }),
});

const buildRepos = (overrides = {}) => {
    const calls = { dlq: [], emails: [], statusTransitions: [], outbox: [] };
    const repos = {
        dlq: {
            lockByIdInScope: async () => DLQ_ENTRY,
            redriveInScope: async (client, args) => {
                calls.dlq.push({ op: "redrive", ...args });
                return { ...DLQ_ENTRY, status: "REDRIVEN", redrive_count: DLQ_ENTRY.redrive_count + 1, last_redriven_at: new Date() };
            },
            listInScope: async () => [],
            countInScope: async () => 0,
            findByIdInScope: async () => DLQ_ENTRY,
        },
        emails: {
            lockByIdInScope: async () => RAW_TERMINAL_EMAIL,
            markRedrivenToRetryWaitInScope: async (client, args) => {
                calls.emails.push({ op: "retry_wait", ...args });
                return { ...RAW_TERMINAL_EMAIL, status: "RETRY_WAIT" };
            },
            findByIdInScope: async () => RAW_TERMINAL_EMAIL,
        },
        statusTransitions: {
            append: async (client, args) => {
                calls.statusTransitions.push(args);
                return { id: "1", ...args };
            },
            listByEmailInScope: async () => [],
        },
        outbox: {
            insertPending: async (client, args) => {
                calls.outbox.push(args);
                return { id: "outbox-1", ...args };
            },
        },
        recipients: { listByEmailInScope: async () => [] },
        deliveryAttempts: { listByEmailInScope: async () => [] },
    };
    for (const [name, methods] of Object.entries(overrides)) {
        repos[name] = { ...repos[name], ...methods };
    }
    return { repos, calls };
};

const build = (overrides = {}, providerSelectionServiceFactory) => {
    const db = buildFakeDb();
    const { repos, calls } = buildRepos(overrides);
    const sink = createMemorySink();
    const logger = createLogger({ sink, level: "debug" });
    const factory = providerSelectionServiceFactory || (() => ({ resolve: async () => ({ providerConfig: { id: "5" }, senderIdentity: { id: "6" } }) }));
    const service = createDlqAdminService({ env: ENV, logger, db, repositories: repos, providerSelectionServiceFactory: factory });
    return { service, calls };
};

test("an eligible RAW terminal email redrives: DLQ REDRIVEN, email RETRY_WAIT, new PENDING outbox row, one status transition", async () => {
    const { service, calls } = build();
    const result = await service.redriveInScope({ id: "1", ...SCOPE, userId: "99", actorType: "USER", requestId: "req-1" });

    assert.equal(result.dlq.status, "REDRIVEN");
    assert.equal(result.email.status, "RETRY_WAIT");

    assert.equal(calls.dlq[0].redrivenByUserId, "99");
    assert.equal(calls.emails[0].op, "retry_wait");
    assert.equal(calls.statusTransitions[0].fromStatus, "FAILED_TERMINAL");
    assert.equal(calls.statusTransitions[0].toStatus, "RETRY_WAIT");
    assert.equal(calls.statusTransitions[0].reason, "dlq_redrive");
    assert.equal(calls.statusTransitions[0].userId, "99");

    // Never calls a queue directly -- only ever a new PENDING outbox row,
    // same as every other retry cycle. The outbox publisher (unchanged)
    // owns turning this into a BullMQ job.
    assert.equal(calls.outbox.length, 1);
    assert.equal(calls.outbox[0].emailId, "10");
    assert.match(calls.outbox[0].jobId, /^email-10-retry-7$/);
    assert.equal(calls.outbox[0].payload.attempt_no, 7);
});

test("attempt_count is never reset by a redrive -- it stays the true total number of provider invocations", async () => {
    const { service, calls } = build();
    await service.redriveInScope({ id: "1", ...SCOPE, userId: null, actorType: "SERVICE", requestId: null });
    assert.equal(calls.statusTransitions[0].attemptNo, 6); // RAW_TERMINAL_EMAIL.attempt_count, untouched
});

test("a second concurrent redrive is rejected with a conflict, never a duplicate outbox row", async () => {
    const { service, calls } = build({ dlq: { redriveInScope: async () => null } });
    await assert.rejects(() => service.redriveInScope({ id: "1", ...SCOPE, userId: null, actorType: "SYSTEM", requestId: null }), (error) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, "CONFLICT");
        return true;
    });
    assert.equal(calls.outbox.length, 0);
});

test("a wrong-tenant DLQ id is a 404, never a 403 that would confirm existence", async () => {
    const { service } = build({ dlq: { lockByIdInScope: async () => null } });
    await assert.rejects(() => service.redriveInScope({ id: "999", ...SCOPE, userId: null, actorType: "SYSTEM", requestId: null }), (error) => {
        assert.equal(error.code, "NOT_FOUND");
        return true;
    });
});

test("a DLQ entry that is not OPEN (already REDRIVEN/RESOLVED) is rejected with a conflict", async () => {
    const { service } = build({ dlq: { lockByIdInScope: async () => ({ ...DLQ_ENTRY, status: "REDRIVEN" }) } });
    await assert.rejects(() => service.redriveInScope({ id: "1", ...SCOPE, userId: null, actorType: "SYSTEM", requestId: null }), (error) => {
        assert.equal(error.code, "CONFLICT");
        return true;
    });
});

test("a DLQ entry past EMAIL_DLQ_MAX_REDRIVES is rejected -- no infinite manual redrive loop", async () => {
    const { service } = build({ dlq: { lockByIdInScope: async () => ({ ...DLQ_ENTRY, redrive_count: 3 }) } });
    await assert.rejects(() => service.redriveInScope({ id: "1", ...SCOPE, userId: null, actorType: "SYSTEM", requestId: null }), (error) => {
        assert.equal(error.code, "UNPROCESSABLE");
        return true;
    });
});

for (const status of ["CANCELLED", "ACCEPTED", "DELIVERY_UNKNOWN", "QUEUED", "RETRY_WAIT", "PROCESSING"]) {
    test(`an email in ${status} (not FAILED_TERMINAL) is rejected -- covers cancelled/already-accepted/ambiguous/still-active in one predicate`, async () => {
        const { service } = build({ emails: { lockByIdInScope: async () => ({ ...RAW_TERMINAL_EMAIL, status }) } });
        await assert.rejects(() => service.redriveInScope({ id: "1", ...SCOPE, userId: null, actorType: "SYSTEM", requestId: null }), (error) => {
            assert.equal(error.code, "CONFLICT");
            return true;
        });
    });
}

test("a TEMPLATE-mode email is rejected with UNPROCESSABLE -- never faked into a render (Phase 7 boundary)", async () => {
    const { service } = build({ emails: { lockByIdInScope: async () => ({ ...RAW_TERMINAL_EMAIL, content_mode: "TEMPLATE" }) } });
    await assert.rejects(() => service.redriveInScope({ id: "1", ...SCOPE, userId: null, actorType: "SYSTEM", requestId: null }), (error) => {
        assert.equal(error.code, "UNPROCESSABLE");
        return true;
    });
});

test("an inactive/wrong-scope provider or sender (providerSelectionService throws) is rejected with UNPROCESSABLE", async () => {
    const { ProviderSelectionError } = require("../../src/services/providerSelection.service");
    const { service } = build({}, () => ({
        resolve: async () => {
            throw new ProviderSelectionError("no active provider is configured");
        },
    }));
    await assert.rejects(() => service.redriveInScope({ id: "1", ...SCOPE, userId: null, actorType: "SYSTEM", requestId: null }), (error) => {
        assert.equal(error.code, "UNPROCESSABLE");
        return true;
    });
});

test("getDetailInScope returns dlq + email + recipients + attempts + transitions, scoped", async () => {
    const { service } = build();
    const detail = await service.getDetailInScope({ id: "1", ...SCOPE });
    assert.equal(detail.dlq.id, "1");
    assert.equal(detail.email.id, "10");
    assert.deepEqual(detail.recipients, []);
    assert.deepEqual(detail.attempts, []);
    assert.deepEqual(detail.transitions, []);
});

test("getDetailInScope on a nonexistent/wrong-tenant id is a 404", async () => {
    const { service } = build({ dlq: { findByIdInScope: async () => null } });
    await assert.rejects(() => service.getDetailInScope({ id: "999", ...SCOPE }), (error) => {
        assert.equal(error.code, "NOT_FOUND");
        return true;
    });
});

test("listInScope clamps limit to the configured maximum", async () => {
    let seenLimit;
    const { service } = build({ dlq: { listInScope: async (client, args) => { seenLimit = args.limit; return []; } } });
    await service.listInScope({ ...SCOPE, limit: 999999 });
    assert.equal(seenLimit, ENV.EMAIL_ADMIN_LIST_MAX_LIMIT);
});
