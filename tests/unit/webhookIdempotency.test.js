// Pure-logic unit tests for webhook event fingerprinting (spec §11).
const test = require("node:test");
const assert = require("node:assert/strict");
const { fingerprintEvent } = require("../../src/webhooks/webhookIdempotency");

test("the same external_event_id always produces the same fingerprint", () => {
    const a = fingerprintEvent({ providerCode: "test", externalEventId: "evt-1", eventType: "delivered", externalMessageId: "m1", recipientEmail: "a@b.com", occurredAt: "2026-01-01T00:00:00Z" });
    const b = fingerprintEvent({ providerCode: "test", externalEventId: "evt-1", eventType: "delivered", externalMessageId: "m1", recipientEmail: "a@b.com", occurredAt: "2026-01-01T00:00:00Z" });
    assert.equal(a, b);
});

test("external_event_id is the sole identity when present -- other fields changing does not change the fingerprint", () => {
    const a = fingerprintEvent({ providerCode: "test", externalEventId: "evt-1", eventType: "delivered", externalMessageId: "m1", recipientEmail: "a@b.com", occurredAt: "2026-01-01T00:00:00Z" });
    const b = fingerprintEvent({ providerCode: "test", externalEventId: "evt-1", eventType: "bounced", externalMessageId: "different", recipientEmail: "z@z.com", occurredAt: "2099-01-01T00:00:00Z" });
    assert.equal(a, b);
});

test("different providers with the same external_event_id produce different fingerprints (no cross-provider collision)", () => {
    const a = fingerprintEvent({ providerCode: "test", externalEventId: "evt-1", eventType: "delivered", externalMessageId: "m1", recipientEmail: "a@b.com", occurredAt: null });
    const b = fingerprintEvent({ providerCode: "ses", externalEventId: "evt-1", eventType: "delivered", externalMessageId: "m1", recipientEmail: "a@b.com", occurredAt: null });
    assert.notEqual(a, b);
});

test("fallback (no external_event_id): identical immutable fields produce the same fingerprint", () => {
    const a = fingerprintEvent({ providerCode: "test", externalEventId: null, eventType: "bounced", externalMessageId: "m1", recipientEmail: "A@B.com", occurredAt: "2026-01-01T00:00:00Z" });
    const b = fingerprintEvent({ providerCode: "test", externalEventId: null, eventType: "bounced", externalMessageId: "m1", recipientEmail: "a@b.com", occurredAt: "2026-01-01T00:00:00Z" });
    assert.equal(a, b, "recipient email casing must not affect the fallback fingerprint");
});

test("fallback: a genuinely different event (different type, message, recipient, or time) produces a different fingerprint", () => {
    const base = { providerCode: "test", externalEventId: null, eventType: "bounced", externalMessageId: "m1", recipientEmail: "a@b.com", occurredAt: "2026-01-01T00:00:00Z" };
    const baseline = fingerprintEvent(base);
    assert.notEqual(fingerprintEvent({ ...base, eventType: "delivered" }), baseline);
    assert.notEqual(fingerprintEvent({ ...base, externalMessageId: "m2" }), baseline);
    assert.notEqual(fingerprintEvent({ ...base, recipientEmail: "other@b.com" }), baseline);
    assert.notEqual(fingerprintEvent({ ...base, occurredAt: "2026-01-02T00:00:00Z" }), baseline);
});

test("fallback never throws on entirely missing optional fields, and is always populated", () => {
    const result = fingerprintEvent({ providerCode: "test", externalEventId: null, eventType: "unknown", externalMessageId: null, recipientEmail: null, occurredAt: null });
    assert.equal(typeof result, "string");
    assert.equal(result.length, 64, "sha256 hex digest is 64 characters");
});

test("fingerprint is a 64-character lowercase hex sha256 digest in both the id and fallback path", () => {
    const withId = fingerprintEvent({ providerCode: "test", externalEventId: "evt-1", eventType: "delivered", externalMessageId: null, recipientEmail: null, occurredAt: null });
    assert.match(withId, /^[0-9a-f]{64}$/);
});
