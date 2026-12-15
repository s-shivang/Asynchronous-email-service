const test = require("node:test");
const assert = require("node:assert/strict");
const { buildMessageListQuerySchema, buildDlqListQuerySchema, summaryQuerySchema } = require("../../src/validators/deliveryAdminRequest");

const messageSchema = buildMessageListQuerySchema({ maxLimit: 200 });
const dlqSchema = buildDlqListQuerySchema({ maxLimit: 200 });

test("accepts an empty query and defaults page to 1", () => {
    const result = messageSchema.safeParse({});
    assert.equal(result.success, true);
    assert.equal(result.data.page, 1);
    assert.equal(result.data.limit, undefined);
});

test("accepts every documented filter together", () => {
    const result = messageSchema.safeParse({
        status: "FAILED_TERMINAL",
        priority: "transactional",
        content_mode: "RAW",
        event_code: "payment.received",
        template_code: "payment_received",
        provider_config_id: "5",
        sender_identity_id: "6",
        recipient: "Someone@Example.com",
        created_from: "2026-01-01T00:00:00Z",
        created_to: "2026-01-31T23:59:59Z",
        request_id: "req-1",
        idempotency_key: "idem-1",
        page: "2",
        limit: "25",
    });
    assert.equal(result.success, true);
    assert.equal(result.data.recipient, "someone@example.com"); // normalized
    assert.equal(result.data.page, 2);
    assert.equal(result.data.limit, 25);
});

test("rejects an unrecognized status value", () => {
    const result = messageSchema.safeParse({ status: "NOT_A_REAL_STATUS" });
    assert.equal(result.success, false);
});

test("rejects an invalid priority", () => {
    assert.equal(messageSchema.safeParse({ priority: "urgent" }).success, false);
});

test("rejects limit above the configured maximum", () => {
    const result = messageSchema.safeParse({ limit: "500" });
    assert.equal(result.success, false);
});

test("rejects an invalid recipient email address", () => {
    const result = messageSchema.safeParse({ recipient: "not-an-email" });
    assert.equal(result.success, false);
});

test("rejects created_from after created_to", () => {
    const result = messageSchema.safeParse({ created_from: "2026-02-01T00:00:00Z", created_to: "2026-01-01T00:00:00Z" });
    assert.equal(result.success, false);
});

test("rejects a non-ISO date string", () => {
    const result = messageSchema.safeParse({ created_from: "not-a-date" });
    assert.equal(result.success, false);
});

test("rejects an unknown query key (unbounded/unexpected input)", () => {
    const result = messageSchema.safeParse({ subject: "leak template data via filter" });
    assert.equal(result.success, false);
});

test("rejects a provider_config_id that is not a positive integer id", () => {
    const result = messageSchema.safeParse({ provider_config_id: "not-an-id" });
    assert.equal(result.success, false);
});

// ---------------------------------------------------------------------------
// DLQ list schema
// ---------------------------------------------------------------------------

test("DLQ schema accepts status/error_class/error_code/source_queue/date filters", () => {
    const result = dlqSchema.safeParse({ status: "OPEN", error_class: "PERMANENT", error_code: "EAUTH", source_queue: "email-transactional", created_from: "2026-01-01T00:00:00Z" });
    assert.equal(result.success, true);
});

test("DLQ schema rejects an unrecognized status", () => {
    assert.equal(dlqSchema.safeParse({ status: "PENDING" }).success, false);
});

test("DLQ schema rejects an unrecognized error_class", () => {
    assert.equal(dlqSchema.safeParse({ error_class: "UNKNOWN" }).success, false);
});

test("DLQ schema enforces the same max-limit bound", () => {
    assert.equal(dlqSchema.safeParse({ limit: "9999" }).success, false);
});

// ---------------------------------------------------------------------------
// Summary schema
// ---------------------------------------------------------------------------

test("summary schema accepts an empty query and an optional from/to range", () => {
    assert.equal(summaryQuerySchema.safeParse({}).success, true);
    assert.equal(summaryQuerySchema.safeParse({ from: "2026-01-01T00:00:00Z", to: "2026-01-31T00:00:00Z" }).success, true);
});

test("summary schema rejects from after to", () => {
    assert.equal(summaryQuerySchema.safeParse({ from: "2026-02-01T00:00:00Z", to: "2026-01-01T00:00:00Z" }).success, false);
});
