const test = require("node:test");
const assert = require("node:assert/strict");
const { createSmtpEmailExecutor } = require("../../src/execution/smtpEmailExecutor");
const { createCredentialEncryption } = require("../../src/security/credentialEncryption");
const { ProviderError } = require("../../src/providers/provider.errors");
const { ProviderSelectionError } = require("../../src/services/providerSelection.service");

const KEY = "a".repeat(64);
const env = { SECRET_ENCRYPTION_KEY: KEY, EMAIL_RAW_SEND_CALLERS: ["bff"] };
const logger = { error: () => {}, warn: () => {}, info: () => {} };
const ATTEMPT = { attemptNo: 1, emailId: "1", tenantId: "10", organizationId: "20" };

const validSmtpConfig = { host: "127.0.0.1", port: 1025, secure: false, connectionTimeoutMs: 10000, greetingTimeoutMs: 10000, socketTimeoutMs: 30000, requireTLS: false };

const encryptedConfigRow = (overrideConfig = {}) => {
    const { encrypt } = createCredentialEncryption(KEY);
    return { id: "5", provider_code: "smtp", secret_fingerprint: "fp", encrypted_config: encrypt(JSON.stringify({ ...validSmtpConfig, ...overrideConfig })) };
};

const baseEmail = (overrides = {}) => ({
    id: "1",
    content_mode: "RAW",
    caller: "bff",
    subject: "Hi",
    rendered_html: "<p>hi</p>",
    rendered_text: "hi",
    reply_to: null,
    provider_config_id: null,
    sender_identity_id: null,
    ...overrides,
});

const RECIPIENTS = [{ email_address: "a@example.com", recipient_type: "TO" }];

const makeDeps = ({ providerSelectionService, providerRegistry, repositories, providerThrottleService }) =>
    createSmtpEmailExecutor({
        env,
        logger,
        db: {},
        repositories: {
            providerConfigs: { findByIdInScopeWithSecret: async () => encryptedConfigRow(), ...repositories?.providerConfigs },
            emails: { markSubmissionStartedInScope: async () => ({ id: "1" }), ...repositories?.emails },
            attachments: { listByEmailInScope: async () => [], ...repositories?.attachments },
        },
        providerRegistry: providerRegistry || { resolve: () => null },
        providerSelectionService: providerSelectionService || { resolve: async () => ({ providerConfig: { id: "5", provider_code: "smtp", secret_fingerprint: "fp" }, senderIdentity: { email_address: "from@example.com", display_name: "From" } }) },
        ...(providerThrottleService ? { providerThrottleService } : {}),
    });

test("TEMPLATE content_mode never sends -- PERMANENT_FAILURE with INVALID_TEMPLATE, no provider lookup performed", async () => {
    let called = false;
    const executor = makeDeps({ providerSelectionService: { resolve: async () => { called = true; } } });
    const outcome = await executor.execute({ email: baseEmail({ content_mode: "TEMPLATE" }), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "PERMANENT_FAILURE");
    assert.equal(outcome.error.type, "INVALID_TEMPLATE");
    assert.equal(called, false);
});

test("a caller no longer in EMAIL_RAW_SEND_CALLERS is rejected at execution time (revalidated, not just at acceptance)", async () => {
    const executor = makeDeps({});
    const outcome = await executor.execute({ email: baseEmail({ caller: "some-other-caller" }), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "PERMANENT_FAILURE");
    assert.equal(outcome.error.type, "UNAUTHORIZED_RAW_SEND");
});

test("a provider selection failure surfaces as PERMANENT_FAILURE carrying the selection error's type", async () => {
    const executor = makeDeps({ providerSelectionService: { resolve: async () => { throw new ProviderSelectionError("no provider", { type: "INVALID_PROVIDER_CONFIG" }); } } });
    const outcome = await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "PERMANENT_FAILURE");
    assert.equal(outcome.error.type, "INVALID_PROVIDER_CONFIG");
});

test("an unregistered provider_code is a PERMANENT_FAILURE, never a crash", async () => {
    const executor = makeDeps({ providerRegistry: { resolve: () => null } });
    const outcome = await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "PERMANENT_FAILURE");
    assert.equal(outcome.error.type, "INVALID_PROVIDER_CONFIG");
});

test("a stored config that fails to decrypt/validate is a PERMANENT_FAILURE and never logs plaintext", async () => {
    const loggedMessages = [];
    const scopedLogger = { ...logger, error: (event, meta) => loggedMessages.push(JSON.stringify(meta)) };
    const executor = createSmtpEmailExecutor({
        env,
        logger: scopedLogger,
        db: {},
        repositories: {
            providerConfigs: { findByIdInScopeWithSecret: async () => ({ id: "5", provider_code: "smtp", secret_fingerprint: "fp", encrypted_config: JSON.stringify({ v: 1, iv: "bad", tag: "bad", ciphertext: "bad" }) }) },
            emails: { markSubmissionStartedInScope: async () => ({ id: "1" }) },
        },
        providerRegistry: { resolve: () => ({ send: async () => ({}) }) },
        providerSelectionService: { resolve: async () => ({ providerConfig: { id: "5", provider_code: "smtp", secret_fingerprint: "fp" }, senderIdentity: { email_address: "from@example.com", display_name: "From" } }) },
    });
    const outcome = await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "PERMANENT_FAILURE");
    assert.equal(outcome.error.type, "INVALID_PROVIDER_CONFIG");
    assert.ok(loggedMessages.every((m) => !m.includes("hunter2")));
});

test("losing the submission-marker race (email no longer claimably PROCESSING) yields AMBIGUOUS, never a send attempt", async () => {
    let sendCalled = false;
    const executor = makeDeps({
        repositories: { emails: { markSubmissionStartedInScope: async () => null } },
        providerRegistry: { resolve: () => ({ send: async () => { sendCalled = true; return {}; } }) },
    });
    const outcome = await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "AMBIGUOUS");
    assert.equal(sendCalled, false);
});

test("a successful send returns SUCCESS with provider=SMTP, providerConfigId, and recipient outcome", async () => {
    const executor = makeDeps({
        providerRegistry: {
            resolve: () => ({
                send: async () => ({ providerMessageId: "abc-123", acceptedRecipients: [{ email: "a@example.com" }], rejectedRecipients: [], safeMetadata: { responseCode: "250" } }),
            }),
        },
    });
    const outcome = await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "SUCCESS");
    assert.equal(outcome.provider, "SMTP");
    assert.equal(outcome.providerConfigId, "5");
    assert.equal(outcome.providerMessageId, "abc-123");
    assert.deepEqual(outcome.recipientOutcome.accepted, [{ email: "a@example.com" }]);
    assert.ok(JSON.parse(outcome.providerResponseReference).responseCode === "250");
});

test("a retryable provider error classifies to RETRYABLE_FAILURE via retryClassifier, carrying provider/providerConfigId", async () => {
    const executor = makeDeps({
        providerRegistry: {
            resolve: () => ({
                send: async () => {
                    throw new ProviderError("timed out", { code: "ETIMEDOUT" });
                },
                normalizeError: (e) => e,
            }),
        },
    });
    const outcome = await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "RETRYABLE_FAILURE");
    assert.equal(outcome.provider, "SMTP");
    assert.equal(outcome.providerConfigId, "5");
});

test("an ambiguous provider error classifies to AMBIGUOUS", async () => {
    const executor = makeDeps({
        providerRegistry: {
            resolve: () => ({
                send: async () => {
                    throw new ProviderError("connection dropped mid-DATA", { ambiguous: true });
                },
                normalizeError: (e) => e,
            }),
        },
    });
    const outcome = await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "AMBIGUOUS");
});

test("a permanent provider error (invalid recipient) classifies to PERMANENT_FAILURE", async () => {
    const executor = makeDeps({
        providerRegistry: {
            resolve: () => ({
                send: async () => {
                    throw new ProviderError("no such user", { smtpCode: 550, type: "INVALID_RECIPIENT" });
                },
                normalizeError: (e) => e,
            }),
        },
    });
    const outcome = await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "PERMANENT_FAILURE");
    assert.equal(outcome.error.type, "INVALID_RECIPIENT");
});

// ---------------------------------------------------------------------------
// Phase 13 (general per-tenant rate limiting, Layer B): provider send
// throttling. A throttled attempt must classify as an ordinary
// RETRYABLE_FAILURE (reusing the ENTIRE existing retry/backoff/DLQ path,
// never a bespoke recovery mechanism) and must never reach the submission
// marker or the provider at all.
// ---------------------------------------------------------------------------
test("a throttled provider (acquire() reports not allowed) -> RETRYABLE_FAILURE, never marks submission-started, never calls send", async () => {
    let markCalled = false;
    let sendCalled = false;
    const executor = makeDeps({
        repositories: { emails: { markSubmissionStartedInScope: async () => { markCalled = true; return { id: "1" }; } } },
        providerRegistry: { resolve: () => ({ send: async () => { sendCalled = true; return {}; } }) },
        providerThrottleService: { acquire: async () => ({ allowed: false, retryAfterMs: 2000, release: async () => {} }) },
    });
    const outcome = await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(outcome.outcome, "RETRYABLE_FAILURE");
    assert.equal(outcome.error.type, "PROVIDER_THROTTLED");
    assert.equal(outcome.providerConfigId, "5");
    assert.equal(markCalled, false);
    assert.equal(sendCalled, false);
});

test("throttle.acquire() is called with the resolved provider's own max_concurrency/max_per_minute", async () => {
    let seenArgs;
    const executor = makeDeps({
        providerSelectionService: { resolve: async () => ({ providerConfig: { id: "77", provider_code: "smtp", secret_fingerprint: "fp", max_concurrency: 5, max_per_minute: 120 }, senderIdentity: { email_address: "from@example.com", display_name: "From" } }) },
        providerRegistry: { resolve: () => ({ send: async () => ({ acceptedRecipients: [], rejectedRecipients: [] }) }) },
        providerThrottleService: {
            acquire: async (args) => {
                seenArgs = args;
                return { allowed: true, release: async () => {} };
            },
        },
    });
    await executor.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.deepEqual(seenArgs, { providerConfigId: "77", maxConcurrency: 5, maxPerMinute: 120 });
});

test("throttle.release() runs after a successful send AND after a provider error -- the slot is never leaked", async () => {
    let releaseCallCount = 0;
    const throttleService = { acquire: async () => ({ allowed: true, release: async () => { releaseCallCount += 1; } }) };

    const success = makeDeps({
        providerRegistry: { resolve: () => ({ send: async () => ({ acceptedRecipients: [], rejectedRecipients: [] }) }) },
        providerThrottleService: throttleService,
    });
    await success.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(releaseCallCount, 1);

    const failing = makeDeps({
        providerRegistry: {
            resolve: () => ({
                send: async () => {
                    throw new ProviderError("boom", { code: "ETIMEDOUT" });
                },
                normalizeError: (e) => e,
            }),
        },
        providerThrottleService: throttleService,
    });
    await failing.execute({ email: baseEmail(), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(releaseCallCount, 2);
});

test("message fields sent to the provider come only from the persisted email/recipients rows, not from any job payload", async () => {
    let seenContext;
    const executor = makeDeps({
        providerRegistry: {
            resolve: () => ({
                send: async (context) => {
                    seenContext = context;
                    return { acceptedRecipients: [], rejectedRecipients: [] };
                },
            }),
        },
    });
    await executor.execute({ email: baseEmail({ subject: "Persisted subject", rendered_html: "<p>persisted</p>" }), recipients: RECIPIENTS, attempt: ATTEMPT });
    assert.equal(seenContext.subject, "Persisted subject");
    assert.equal(seenContext.html, "<p>persisted</p>");
    assert.equal(seenContext.from.email, "from@example.com");
    assert.deepEqual(seenContext.recipients, [{ email: "a@example.com", type: "TO" }]);
});
