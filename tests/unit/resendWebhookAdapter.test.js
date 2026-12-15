// Workstream 4: Resend's webhook adapter, verified against a real Svix-style
// signature this test computes itself (same scheme Resend actually uses:
// HMAC-SHA256 of "<svix-id>.<svix-timestamp>.<rawBody>", keyed by the
// base64 bytes after a "whsec_" prefix).
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createResendWebhookAdapter } = require("../../src/webhooks/providers/resend.webhookAdapter");
const { ProviderError } = require("../../src/providers/provider.errors");

const SECRET_BYTES = crypto.randomBytes(24);
const WEBHOOK_SECRET = `whsec_${SECRET_BYTES.toString("base64")}`;

const sign = ({ rawBody, svixId = "msg_1", svixTimestamp = String(Math.floor(Date.now() / 1000)), secretBytes = SECRET_BYTES }) => {
    const signedContent = `${svixId}.${svixTimestamp}.${rawBody}`;
    const signature = crypto.createHmac("sha256", secretBytes).update(signedContent).digest("base64");
    return { headers: { "svix-id": svixId, "svix-timestamp": svixTimestamp, "svix-signature": `v1,${signature}` } };
};

test("a correctly signed request verifies", () => {
    const adapter = createResendWebhookAdapter();
    const rawBody = Buffer.from(JSON.stringify({ type: "email.delivered" }));
    const { headers } = sign({ rawBody: rawBody.toString("utf8") });
    assert.equal(adapter.verifyWebhook({ rawBody, headers }, { webhookSecret: WEBHOOK_SECRET }), true);
});

test("a tampered body fails verification", () => {
    const adapter = createResendWebhookAdapter();
    const rawBody = Buffer.from(JSON.stringify({ type: "email.delivered" }));
    const { headers } = sign({ rawBody: rawBody.toString("utf8") });
    const tampered = Buffer.from(JSON.stringify({ type: "email.bounced" }));
    assert.equal(adapter.verifyWebhook({ rawBody: tampered, headers }, { webhookSecret: WEBHOOK_SECRET }), false);
});

test("the wrong secret fails verification", () => {
    const adapter = createResendWebhookAdapter();
    const rawBody = Buffer.from(JSON.stringify({ type: "email.delivered" }));
    const { headers } = sign({ rawBody: rawBody.toString("utf8") });
    const wrongSecret = `whsec_${crypto.randomBytes(24).toString("base64")}`;
    assert.equal(adapter.verifyWebhook({ rawBody, headers }, { webhookSecret: wrongSecret }), false);
});

test("missing svix headers fail verification (never throw)", () => {
    const adapter = createResendWebhookAdapter();
    const rawBody = Buffer.from(JSON.stringify({ type: "email.delivered" }));
    assert.equal(adapter.verifyWebhook({ rawBody, headers: {} }, { webhookSecret: WEBHOOK_SECRET }), false);
});

test("a timestamp far outside the tolerance window fails verification (replay protection)", () => {
    const adapter = createResendWebhookAdapter();
    const rawBody = Buffer.from(JSON.stringify({ type: "email.delivered" }));
    const staleTimestamp = String(Math.floor(Date.now() / 1000) - 3600);
    const { headers } = sign({ rawBody: rawBody.toString("utf8"), svixTimestamp: staleTimestamp });
    assert.equal(adapter.verifyWebhook({ rawBody, headers }, { webhookSecret: WEBHOOK_SECRET }), false);
});

test("no webhook secret configured throws a distinct INVALID_PROVIDER_CONFIG error, never silently accepts", () => {
    const adapter = createResendWebhookAdapter();
    const rawBody = Buffer.from("{}");
    assert.throws(() => adapter.verifyWebhook({ rawBody, headers: {} }, { webhookSecret: null }), (error) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.type, "INVALID_PROVIDER_CONFIG");
        return true;
    });
});

test("a multi-signature svix-signature header verifies against any matching entry (key-rotation support)", () => {
    const adapter = createResendWebhookAdapter();
    const rawBody = Buffer.from(JSON.stringify({ type: "email.delivered" }));
    const { headers } = sign({ rawBody: rawBody.toString("utf8") });
    headers["svix-signature"] = `v1,bm90dGhlcmlnaHRvbmU= ${headers["svix-signature"]}`;
    assert.equal(adapter.verifyWebhook({ rawBody, headers }, { webhookSecret: WEBHOOK_SECRET }), true);
});

test("parseWebhook returns exactly one event (Resend never batches)", () => {
    const adapter = createResendWebhookAdapter();
    const rawBody = Buffer.from(JSON.stringify({ type: "email.delivered", id: "evt_1" }));
    const events = adapter.parseWebhook({ rawBody });
    assert.equal(events.length, 1);
    assert.equal(events[0].id, "evt_1");
});

test("parseWebhook rejects malformed JSON as INVALID_PAYLOAD, never crashes", () => {
    const adapter = createResendWebhookAdapter();
    assert.throws(() => adapter.parseWebhook({ rawBody: Buffer.from("not json") }), (error) => {
        assert.equal(error.type, "INVALID_PAYLOAD");
        return true;
    });
});

test("normalizeWebhookEvent: email.delivered -> DELIVERED", () => {
    const adapter = createResendWebhookAdapter();
    const normalized = adapter.normalizeWebhookEvent({ type: "email.delivered", id: "evt_1", created_at: "2026-01-01T00:00:00Z", data: { email_id: "msg_1", to: ["to@example.com"] } });
    assert.equal(normalized.normalizedType, "DELIVERED");
    assert.equal(normalized.externalMessageId, "msg_1");
    assert.equal(normalized.recipientEmail, "to@example.com");
    assert.equal(normalized.occurredAt, "2026-01-01T00:00:00Z");
});

test("normalizeWebhookEvent: email.delivery_delayed -> DEFERRED", () => {
    const adapter = createResendWebhookAdapter();
    const normalized = adapter.normalizeWebhookEvent({ type: "email.delivery_delayed", data: { email_id: "msg_1" } });
    assert.equal(normalized.normalizedType, "DEFERRED");
});

test("normalizeWebhookEvent: email.complained -> COMPLAINED", () => {
    const adapter = createResendWebhookAdapter();
    const normalized = adapter.normalizeWebhookEvent({ type: "email.complained", data: { email_id: "msg_1" } });
    assert.equal(normalized.normalizedType, "COMPLAINED");
    assert.equal(normalized.bounceClassification, null);
});

test("normalizeWebhookEvent: email.bounced with bounce.type 'Permanent' -> BOUNCED/HARD_BOUNCE", () => {
    const adapter = createResendWebhookAdapter();
    const normalized = adapter.normalizeWebhookEvent({ type: "email.bounced", data: { email_id: "msg_1", bounce: { type: "Permanent" } } });
    assert.equal(normalized.normalizedType, "BOUNCED");
    assert.equal(normalized.bounceClassification, "HARD_BOUNCE");
});

test("normalizeWebhookEvent: email.bounced with bounce.type 'Transient' -> BOUNCED/SOFT_BOUNCE", () => {
    const adapter = createResendWebhookAdapter();
    const normalized = adapter.normalizeWebhookEvent({ type: "email.bounced", data: { email_id: "msg_1", bounce: { type: "Transient" } } });
    assert.equal(normalized.bounceClassification, "SOFT_BOUNCE");
});

test("normalizeWebhookEvent: email.bounced with no bounce sub-type defaults to SOFT_BOUNCE (conservative: never over-suppress on uncertain information)", () => {
    const adapter = createResendWebhookAdapter();
    const normalized = adapter.normalizeWebhookEvent({ type: "email.bounced", data: { email_id: "msg_1" } });
    assert.equal(normalized.bounceClassification, "SOFT_BOUNCE");
});

test("normalizeWebhookEvent: an unrecognized event type maps to UNKNOWN, never throws", () => {
    const adapter = createResendWebhookAdapter();
    const normalized = adapter.normalizeWebhookEvent({ type: "email.clicked", data: {} });
    assert.equal(normalized.normalizedType, "UNKNOWN");
});

test("normalizeWebhookEvent: recipientEmail is null when the event lists multiple recipients (cannot attribute unambiguously)", () => {
    const adapter = createResendWebhookAdapter();
    const normalized = adapter.normalizeWebhookEvent({ type: "email.delivered", data: { email_id: "msg_1", to: ["a@example.com", "b@example.com"] } });
    assert.equal(normalized.recipientEmail, null);
});

test("getWebhookCapabilities reports the Workstream 4 capability set", () => {
    const adapter = createResendWebhookAdapter();
    assert.deepEqual(adapter.getWebhookCapabilities(), { supports_webhooks: true, supports_delivery_events: true, supports_complaints: true, supports_bounces: true });
});
