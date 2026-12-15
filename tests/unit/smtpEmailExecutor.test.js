const test = require("node:test");
const assert = require("node:assert/strict");
const { createSmtpEmailExecutor } = require("../../src/execution/smtpEmailExecutor");
const { ProviderError } = require("../../src/providers/provider.errors");

const env = { EMAIL_RAW_SEND_CALLERS: ["bff"] };
const logger = { error: () => {}, warn: () => {}, info: () => {} };
const ATTEMPT = { attemptNo: 1, emailId: "1", tenantId: "10", organizationId: "20" };

const baseEmail = (overrides = {}) => ({
    id: "1",
    content_mode: "RAW",
    caller: "bff",
    subject: "Hi",
    rendered_html: "<p>hi</p>",
    rendered_text: "hi",
    reply_to: null,
    ...overrides,
});

const RECIPIENTS = [{ email_address: "a@example.com", recipient_type: "TO" }];

const makeExecutor = ({ smtpAdapter, repositories, smtpRateLimitService } = {}) =>
    createSmtpEmailExecutor({
        env,
        logger,
        db: {},
        repositories: {
            emails: { markSubmissionStartedInScope: async () => ({ id: "1" }), ...repositories?.emails },
        },
        smtpAdapter: smtpAdapter || { send: async () => ({ providerMessageId: "m-1", acceptedRecipients: [], rejectedRecipients: [], safeMetadata: {} }), normalizeError: (e) => e },
        smtpRateLimitService: smtpRateLimitService || { consume: async () => ({ allowed: true, degraded: false, retryAfterMs: 0 }) },
    });

test("both RAW and TEMPLATE emails send using the persisted rendered snapshot on email_messages", async () => {
    let seenContext;
    const executor = makeExecutor({
        smtpAdapter: {
            send: async (ctx) => {
                seenContext = ctx;
                return { providerMessageId: "tpl-1", acceptedRecipients: [{ email: "a@example.com" }], rejectedRecipients: [], safeMetadata: { responseCode: "250" } };
            },
        },
    });

    const outcome = await executor.execute({
        email: baseEmail({ content_mode: "TEMPLATE", subject: "Frozen Subject", rendered_html: "<p>Frozen</p>", rendered_text: "Frozen" }),
        recipients: RECIPIENTS,
        attempt: ATTEMPT,
    });

    assert.equal(outcome.outcome, "SUCCESS");
    assert.equal(outcome.provider, "SMTP");
    assert.equal(seenContext.subject, "Frozen Subject");
    assert.equal(seenContext.html, "<p>Frozen</p>");
    assert.equal(seenContext.text, "Frozen");
    assert.deepEqual(seenContext.recipients, [{ email: "a@example.com", type: "TO" }]);
});

test("TEMPLATE email missing its rendered snapshot fails as PERMANENT_FAILURE with INVALID_TEMPLATE", async () => {
    let sendCalled = false;
    const executor = makeExecutor({
        smtpAdapter: { send: async () => { sendCalled = true; return {}; } },
    });

    const outcome = await executor.execute({
        email: baseEmail({ content_mode: "TEMPLATE", subject: null, rendered_html: null, rendered_text: null }),
        recipients: RECIPIENTS,
        attempt: ATTEMPT,
    });

    assert.equal(outcome.outcome, "PERMANENT_FAILURE");
    assert.equal(outcome.error.type, "INVALID_TEMPLATE");
    assert.equal(sendCalled, false);
});

test("a caller no longer in EMAIL_RAW_SEND_CALLERS is rejected at execution time (revalidated for RAW mode)", async () => {
    const executor = makeExecutor();
    const outcome = await executor.execute({ email: baseEmail({ caller: "some-other-caller" }), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "PERMANENT_FAILURE");
    assert.equal(outcome.error.type, "UNAUTHORIZED_RAW_SEND");
});

test("global SMTP rate limit exceeded -> RETRYABLE_FAILURE (SMTP_RATE_LIMITED), never marks submission-started, never calls send", async () => {
    let markCalled = false;
    let sendCalled = false;
    const executor = makeExecutor({
        repositories: { emails: { markSubmissionStartedInScope: async () => { markCalled = true; return { id: "1" }; } } },
        smtpAdapter: { send: async () => { sendCalled = true; return {}; } },
        smtpRateLimitService: { consume: async () => ({ allowed: false, degraded: false, retryAfterMs: 1500 }) },
    });

    const outcome = await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "RETRYABLE_FAILURE");
    assert.equal(outcome.error.type, "SMTP_RATE_LIMITED");
    assert.equal(outcome.provider, "SMTP");
    assert.equal(markCalled, false);
    assert.equal(sendCalled, false);
});

test("losing the submission-marker race yields AMBIGUOUS, never calls SMTP", async () => {
    let sendCalled = false;
    const executor = makeExecutor({
        repositories: { emails: { markSubmissionStartedInScope: async () => null } },
        smtpAdapter: { send: async () => { sendCalled = true; return {}; } },
    });
    const outcome = await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "AMBIGUOUS");
    assert.equal(sendCalled, false);
});

test("successful send returns SUCCESS with provider=SMTP and recipient outcome", async () => {
    const executor = makeExecutor({
        smtpAdapter: {
            send: async () => ({
                providerMessageId: "abc-123",
                acceptedRecipients: [{ email: "a@example.com" }],
                rejectedRecipients: [],
                safeMetadata: { responseCode: "250" },
            }),
        },
    });
    const outcome = await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "SUCCESS");
    assert.equal(outcome.provider, "SMTP");
    assert.equal(outcome.providerMessageId, "abc-123");
    assert.deepEqual(outcome.recipientOutcome.accepted, [{ email: "a@example.com" }]);
    assert.equal(JSON.parse(outcome.providerResponseReference).responseCode, "250");
});

test("retryable, ambiguous, and permanent SMTP errors classify accurately", async () => {
    const retryable = makeExecutor({
        smtpAdapter: {
            send: async () => { throw new ProviderError("timed out", { code: "ETIMEDOUT" }); },
            normalizeError: (e) => e,
        },
    });
    assert.equal((await retryable.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT })).outcome, "RETRYABLE_FAILURE");

    const ambiguous = makeExecutor({
        smtpAdapter: {
            send: async () => { throw new ProviderError("connection dropped mid-DATA", { ambiguous: true }); },
            normalizeError: (e) => e,
        },
    });
    assert.equal((await ambiguous.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT })).outcome, "AMBIGUOUS");

    const permanent = makeExecutor({
        smtpAdapter: {
            send: async () => { throw new ProviderError("no such user", { smtpCode: 550, type: "INVALID_RECIPIENT" }); },
            normalizeError: (e) => e,
        },
    });
    const permOutcome = await permanent.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(permOutcome.outcome, "PERMANENT_FAILURE");
    assert.equal(permOutcome.error.type, "INVALID_RECIPIENT");
});
