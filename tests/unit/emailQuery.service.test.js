// Pure-logic unit tests for emailQuery.service.js's Phase 6 additions
// (listInScope, getAttemptsInScope, getTransitionsInScope, getSummaryInScope)
// against fake repositories. Real SQL filtering/pagination is proven in
// tests/integration/deliveryAdmin.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEmailQueryService } = require("../../src/services/emailQuery.service");
const { AppError } = require("../../src/errors/AppError");

const ENV = { EMAIL_ADMIN_LIST_DEFAULT_LIMIT: 50, EMAIL_ADMIN_LIST_MAX_LIMIT: 200 };
const SCOPE = { tenantId: "12", organizationId: "45" };

const buildRepos = (overrides = {}) => ({
    emails: {
        listInScope: async () => [],
        countInScope: async () => 0,
        countByStatusInScope: async () => [],
        findByIdInScope: async () => ({ id: "10", tenant_id: "12", organization_id: "45" }),
        ...overrides.emails,
    },
    dlq: { countInScope: async () => 0, ...overrides.dlq },
    deliveryAttempts: { listByEmailInScope: async () => [], ...overrides.deliveryAttempts },
    statusTransitions: { listByEmailInScope: async () => [], ...overrides.statusTransitions },
    recipients: { listByEmailInScope: async () => [], ...overrides.recipients },
    outbox: { listByEmailInScope: async () => [], ...overrides.outbox },
});

const build = (overrides = {}) => createEmailQueryService({ env: ENV, db: {}, repositories: buildRepos(overrides) });

test("listInScope clamps a huge limit down to the configured maximum", async () => {
    let seenLimit;
    const service = build({ emails: { listInScope: async (db, args) => { seenLimit = args.limit; return []; } } });
    await service.listInScope({ ...SCOPE, limit: 999999 });
    assert.equal(seenLimit, ENV.EMAIL_ADMIN_LIST_MAX_LIMIT);
});

test("listInScope defaults limit and floors page at 1", async () => {
    let seenLimit;
    let seenOffset;
    const service = build({ emails: { listInScope: async (db, args) => { seenLimit = args.limit; seenOffset = args.offset; return []; } } });
    await service.listInScope({ ...SCOPE, page: -5 });
    assert.equal(seenLimit, ENV.EMAIL_ADMIN_LIST_DEFAULT_LIMIT);
    assert.equal(seenOffset, 0);
});

test("listInScope computes offset from page and limit", async () => {
    let seenOffset;
    const service = build({ emails: { listInScope: async (db, args) => { seenOffset = args.offset; return []; } } });
    await service.listInScope({ ...SCOPE, page: 3, limit: 20 });
    assert.equal(seenOffset, 40);
});

test("listInScope returns a stable pagination envelope with total_pages rounded up", async () => {
    const service = build({ emails: { countInScope: async () => 213 } });
    const result = await service.listInScope({ ...SCOPE, limit: 50 });
    assert.deepEqual(result.pagination, { page: 1, limit: 50, total: 213, total_pages: 5 });
});

test("listInScope's row presenter never includes subject/html/text/template_data (spec §27)", async () => {
    const service = build({
        emails: {
            listInScope: async () => [{ id: "1", status: "ACCEPTED", priority: "transactional", subject: "should not leak", recipient_count: 1, accepted_count: 1, failed_count: 0, created_at: new Date() }],
        },
    });
    const result = await service.listInScope({ ...SCOPE });
    assert.equal(result.items[0].subject, undefined);
    assert.equal(result.items[0].html, undefined);
    assert.equal(result.items[0].template_data, undefined);
    assert.equal(result.items[0].recipientCount, 1);
});

test("getAttemptsInScope 404s for a nonexistent/wrong-tenant email before querying attempts", async () => {
    let attemptsQueried = false;
    const service = build({
        emails: { findByIdInScope: async () => null },
        deliveryAttempts: { listByEmailInScope: async () => { attemptsQueried = true; return []; } },
    });
    await assert.rejects(() => service.getAttemptsInScope({ id: "999", ...SCOPE }), (error) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.code, "NOT_FOUND");
        return true;
    });
    assert.equal(attemptsQueried, false);
});

test("getAttemptsInScope exposes provider/errorClass, never a raw provider response body", async () => {
    const service = build({
        deliveryAttempts: {
            listByEmailInScope: async () => [
                { id: "1", attempt_no: 1, provider: "SMTP", result: "SUCCESS", error_class: null, error_code: null, retryable: false, provider_response_reference: '{"responseCode":"250"}' },
            ],
        },
    });
    const attempts = await service.getAttemptsInScope({ id: "10", ...SCOPE });
    assert.equal(attempts[0].provider, "SMTP");
    assert.equal(attempts[0].providerResponseReference, '{"responseCode":"250"}');
});

test("getTransitionsInScope 404s for a nonexistent/wrong-tenant email", async () => {
    const service = build({ emails: { findByIdInScope: async () => null } });
    await assert.rejects(() => service.getTransitionsInScope({ id: "999", ...SCOPE }), (error) => {
        assert.equal(error.code, "NOT_FOUND");
        return true;
    });
});

test("getTransitionsInScope returns ordered from/to/reason/actor/request/created_at", async () => {
    const service = build({
        statusTransitions: {
            listByEmailInScope: async () => [{ from_status: "QUEUED", to_status: "PROCESSING", reason: "processing_started", actor_type: "SYSTEM", user_id: null, request_id: "req-1", created_at: new Date() }],
        },
    });
    const transitions = await service.getTransitionsInScope({ id: "10", ...SCOPE });
    assert.equal(transitions[0].fromStatus, "QUEUED");
    assert.equal(transitions[0].toStatus, "PROCESSING");
    assert.equal(transitions[0].reason, "processing_started");
});

test("getSummaryInScope defaults every known status to 0 and merges real counts in", async () => {
    const service = build({
        emails: { countByStatusInScope: async () => [{ status: "ACCEPTED", n: 5 }, { status: "FAILED_TERMINAL", n: 2 }] },
        dlq: { countInScope: async () => 1 },
    });
    const summary = await service.getSummaryInScope({ ...SCOPE });
    assert.equal(summary.accepted, 5);
    assert.equal(summary.failed_terminal, 2);
    assert.equal(summary.queued, 0);
    assert.equal(summary.delivery_unknown, 0);
    assert.equal(summary.open_dlq, 1);
});

test("getSummaryInScope exposes only supported statuses and never includes delivered/bounced/complained/suppressed", async () => {
    const service = build();
    const summary = await service.getSummaryInScope({ ...SCOPE });
    assert.equal(summary.delivered, undefined);
    assert.equal(summary.bounced, undefined);
    assert.equal(summary.complained, undefined);
    assert.equal(summary.suppressed, undefined);
    assert.equal(summary.accepted, 0);
});
