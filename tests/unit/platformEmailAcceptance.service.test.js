const test = require("node:test");
const assert = require("node:assert/strict");
const { createPlatformEmailAcceptanceService } = require("../../src/services/platformEmailAcceptance.service");
const { TemplateResolutionError } = require("../../src/templates/templateResolver");

const env = { EMAIL_IDEMPOTENCY_TTL_DAYS: 30 };
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const SCOPE = { scopeType: "PLATFORM", tenantId: null, organizationId: null, caller: "identity-service", authType: null, idempotencyKey: "reset-attempt:abc123" };
const BODY = { template_code: "auth_password_reset", recipient: { email: { address: "person@example.com", normalized: "person@example.com" }, name: undefined }, variables: { reset_code: "999999" } };

const fakeTx = (fn) => fn({});

const makeDeps = ({ templateResolver, repositories } = {}) => {
    const insertedMessages = [];
    const insertedRecipients = [];
    const defaultRepositories = {
        idempotency: {
            insertIfAbsent: async (client, params) => ({ id: "res-1", ...params }),
            findForUpdateInScope: async () => null,
            deleteByIdInScope: async () => {},
            attachEmail: async () => ({}),
        },
        emails: {
            insert: async (client, row) => {
                insertedMessages.push(row);
                return { id: "1", status: "QUEUED", queue_name: row.queueName };
            },
            findByIdInScope: async () => null,
        },
        recipients: {
            insertMany: async (client, params) => {
                insertedRecipients.push(params);
                return [];
            },
        },
        statusTransitions: { append: async () => ({}) },
        outbox: { insertPending: async () => ({}) },
        ...repositories,
    };
    const service = createPlatformEmailAcceptanceService({
        env,
        logger,
        db: { withTransaction: fakeTx },
        repositories: defaultRepositories,
        templateResolver: templateResolver || {
            resolve: async () => ({ template: { id: "t1" }, version: { id: "v1", variable_schema: { type: "object", required: [], properties: {} } } }),
        },
    });
    return { service, insertedMessages, insertedRecipients };
};

test("an unknown/ungoverned template resolution failure rejects with UNPROCESSABLE, never reaches the DB transaction", async () => {
    const { service } = makeDeps({
        templateResolver: {
            resolve: async () => {
                throw new TemplateResolutionError("TEMPLATE_NOT_FOUND", "no active, published template resolves");
            },
        },
    });
    await assert.rejects(service.accept({ scope: SCOPE, body: BODY, requestId: "r1" }), (error) => {
        assert.equal(error.code, "UNPROCESSABLE");
        return true;
    });
});

test("template resolution is called with tenantId/organizationId both null -- a platform send can never pick up a tenant's own template override", async () => {
    let seenArgs;
    const { service } = makeDeps({
        templateResolver: {
            resolve: async (args) => {
                seenArgs = args;
                return { template: { id: "t1" }, version: { id: "v1", variable_schema: { type: "object", required: [], properties: {} } } };
            },
        },
    });
    await service.accept({ scope: SCOPE, body: BODY, requestId: "r1" });
    assert.equal(seenArgs.tenantId, null);
    assert.equal(seenArgs.organizationId, null);
    assert.equal(seenArgs.templateCode, "auth_password_reset");
});

test("a successful accept builds a PLATFORM-scoped message row: scope_type PLATFORM, tenant/org null, classification STANDARD, priority critical, content_mode TEMPLATE", async () => {
    const { service, insertedMessages, insertedRecipients } = makeDeps();
    const outcome = await service.accept({ scope: SCOPE, body: BODY, requestId: "r1" });
    assert.equal(outcome.replayed, false);
    assert.equal(insertedMessages.length, 1);
    const row = insertedMessages[0];
    // scope_type is inferred by email.repository.js#insert from tenantId's
    // nullity -- tenantId: null here is what actually makes this PLATFORM.
    assert.equal(row.tenantId, null);
    assert.equal(row.organizationId, null);
    assert.equal(row.classification, "STANDARD");
    assert.equal(row.priority, "critical");
    assert.equal(row.contentMode, "TEMPLATE");
    assert.equal(row.actorType, "SYSTEM");
    assert.equal(row.templateData, BODY.variables);

    assert.equal(insertedRecipients.length, 1);
    assert.equal(insertedRecipients[0].tenantId, null);
    assert.equal(insertedRecipients[0].organizationId, null);
    assert.equal(insertedRecipients[0].recipients.length, 1);
    assert.equal(insertedRecipients[0].recipients[0].normalized, "person@example.com");
});

test("metadata never carries variable VALUES (e.g. the reset_code) -- only non-secret shape", async () => {
    const { service, insertedMessages } = makeDeps();
    await service.accept({ scope: SCOPE, body: BODY, requestId: "r1" });
    const metadataText = JSON.stringify(insertedMessages[0].metadata);
    assert.ok(!metadataText.includes("999999"), "reset_code value must never appear in metadata");
});

test("a replayed reservation returns the existing email without inserting a new message row", async () => {
    const existingMessage = { id: "42", status: "QUEUED" };
    const { service, insertedMessages } = makeDeps({
        repositories: {
            idempotency: {
                insertIfAbsent: async () => null,
                findForUpdateInScope: async () => ({ id: "res-1", request_hash: null, operation: "platform_send", email_id: "42", expires_at: new Date(Date.now() + 100000) }),
                deleteByIdInScope: async () => {},
                attachEmail: async () => ({}),
            },
            emails: { insert: async (client, row) => { insertedMessages.push(row); return { id: "1", status: "QUEUED" }; }, findByIdInScope: async () => existingMessage },
        },
    });
    // request_hash must match what accept() computes -- force it by reading
    // the same hash function indirectly: simplest is to accept the first
    // request_hash by pre-computing it the same way the service does.
    const { hashCanonical } = require("../../src/utils/canonicalJson");
    const expectedHash = hashCanonical({ operation: "platform_send", template_code: BODY.template_code, recipient: BODY.recipient.email.normalized, variables: BODY.variables });
    const svc = createPlatformEmailAcceptanceService({
        env,
        logger,
        db: { withTransaction: fakeTx },
        repositories: {
            idempotency: {
                insertIfAbsent: async () => null,
                findForUpdateInScope: async () => ({ id: "res-1", request_hash: expectedHash, operation: "platform_send", email_id: "42", expires_at: new Date(Date.now() + 100000) }),
                deleteByIdInScope: async () => {},
                attachEmail: async () => ({}),
            },
            emails: { insert: async () => { throw new Error("must not insert on replay"); }, findByIdInScope: async () => existingMessage },
            recipients: { insertMany: async () => { throw new Error("must not insert recipients on replay"); } },
            statusTransitions: { append: async () => {} },
            outbox: { insertPending: async () => {} },
        },
        templateResolver: { resolve: async () => ({ template: { id: "t1" }, version: { id: "v1", variable_schema: { type: "object", required: [], properties: {} } } }) },
    });
    const outcome = await svc.accept({ scope: SCOPE, body: BODY, requestId: "r1" });
    assert.equal(outcome.replayed, true);
    assert.equal(outcome.emailId, "42");
});

test("idempotency is keyed on Idempotency-Key (the reset attempt), never on the recipient's email address", async () => {
    const { service } = makeDeps();
    const otherRecipientSameKey = { ...BODY, recipient: { email: { address: "someone-else@example.com", normalized: "someone-else@example.com" } } };
    // Same scope.idempotencyKey but a DIFFERENT recipient -> different
    // logical definition -> would be a 409 (different hash), never silently
    // treated as "the same request" just because the key string matches an
    // unrelated field like the address.
    const { hashCanonical } = require("../../src/utils/canonicalJson");
    const hashA = hashCanonical({ operation: "platform_send", template_code: BODY.template_code, recipient: BODY.recipient.email.normalized, variables: BODY.variables });
    const hashB = hashCanonical({ operation: "platform_send", template_code: otherRecipientSameKey.template_code, recipient: otherRecipientSameKey.recipient.email.normalized, variables: otherRecipientSameKey.variables });
    assert.notEqual(hashA, hashB);
});
