const test = require("node:test");
const assert = require("node:assert/strict");
const { parseEmailJobPayload } = require("../../src/validators/emailJobPayload");

const VALID = { emailId: "1", tenantId: "12", organizationId: "45", queueName: "email-transactional", outboxId: "9" };

test("a well-formed payload parses and keeps BIGINT ids as strings", () => {
    const result = parseEmailJobPayload(VALID);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, VALID);
});

test("missing or non-numeric ids are rejected", () => {
    for (const field of ["emailId", "tenantId", "organizationId", "outboxId"]) {
        const rest = { ...VALID };
        delete rest[field];
        assert.equal(parseEmailJobPayload(rest).ok, false, `missing ${field}`);
        assert.equal(parseEmailJobPayload({ ...VALID, [field]: "not-a-number" }).ok, false, `bad ${field}`);
        assert.equal(parseEmailJobPayload({ ...VALID, [field]: "0" }).ok, false, `zero ${field}`);
    }
});

test("large BIGINT ids beyond Number.MAX_SAFE_INTEGER survive as exact strings", () => {
    const huge = { ...VALID, emailId: "9223372036854775807" };
    const result = parseEmailJobPayload(huge);
    assert.equal(result.ok, true);
    assert.equal(result.value.emailId, "9223372036854775807");
});

// Phase 15 (Workstream 2, Platform/System Email): a PLATFORM-scoped
// email_outbox row has tenant_id = organization_id = NULL, and the
// publisher copies those columns verbatim into the job payload -- this
// MUST parse successfully, or a real platform send job is silently marked
// FAILED by BullMQ and the email is stuck QUEUED forever (a genuine
// regression this test caught during development: the schema originally
// required a non-null bigint string for both fields unconditionally).
test("tenantId/organizationId = null is accepted (a PLATFORM-scoped job) -- but emailId/outboxId must never be null", () => {
    const platformPayload = { ...VALID, tenantId: null, organizationId: null };
    const result = parseEmailJobPayload(platformPayload);
    assert.equal(result.ok, true);
    assert.equal(result.value.tenantId, null);
    assert.equal(result.value.organizationId, null);

    assert.equal(parseEmailJobPayload({ ...VALID, emailId: null }).ok, false);
    assert.equal(parseEmailJobPayload({ ...VALID, outboxId: null }).ok, false);
});

test("unknown extra fields are rejected (strict payload, no room for content to leak in)", () => {
    assert.equal(parseEmailJobPayload({ ...VALID, subject: "leaked" }).ok, false);
    assert.equal(parseEmailJobPayload({ ...VALID, html: "<p>leaked</p>" }).ok, false);
});

test("non-object payloads are rejected", () => {
    for (const bad of [null, undefined, "string", 42, []]) {
        assert.equal(parseEmailJobPayload(bad).ok, false);
    }
});
