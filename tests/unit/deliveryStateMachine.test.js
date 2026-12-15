// Pure-logic unit tests for the Phase 10 delivery-feedback state machine
// (spec §25-28). No I/O -- webhookProcessor.service.js applies whatever
// this module decides; the real DB-transactional path is exercised in
// tests/integration/webhookDelivery.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateRecipientTransition, deriveMessageStatus } = require("../../src/webhooks/deliveryStateMachine");

test("DELIVERED event on a PENDING recipient applies", () => {
    const result = evaluateRecipientTransition({ currentStatus: "PENDING", lastWebhookEventAt: null, normalizedType: "DELIVERED", occurredAt: "2026-01-01T00:00:00Z" });
    assert.equal(result.apply, true);
    assert.equal(result.nextStatus, "DELIVERED");
    assert.equal(result.timestampField, "delivered_at");
});

test("DEFERRED never mutates recipient status (event-only signal)", () => {
    const result = evaluateRecipientTransition({ currentStatus: "PENDING", lastWebhookEventAt: null, normalizedType: "DEFERRED", occurredAt: "2026-01-01T00:00:00Z" });
    assert.equal(result.apply, false);
    assert.equal(result.reason, "event_type_is_not_a_recipient_outcome");
});

test("UNKNOWN never mutates recipient status", () => {
    const result = evaluateRecipientTransition({ currentStatus: "PENDING", lastWebhookEventAt: null, normalizedType: "UNKNOWN", occurredAt: null });
    assert.equal(result.apply, false);
});

test("out-of-order: a stale event (older occurredAt than last applied) is rejected before any terminal-conflict check runs", () => {
    const result = evaluateRecipientTransition({
        currentStatus: "PENDING",
        lastWebhookEventAt: "2026-01-02T00:00:00Z",
        normalizedType: "BOUNCED",
        occurredAt: "2026-01-01T00:00:00Z",
    });
    assert.equal(result.apply, false);
    assert.equal(result.reason, "stale_out_of_order");
});

test("an event with no occurredAt at all gets no out-of-order protection (treated as now)", () => {
    const result = evaluateRecipientTransition({ currentStatus: "PENDING", lastWebhookEventAt: "2026-01-05T00:00:00Z", normalizedType: "DELIVERED", occurredAt: null });
    assert.equal(result.apply, true);
});

test("terminal conflict: DELIVERED never downgraded to a HARD_BOUNCE", () => {
    const result = evaluateRecipientTransition({ currentStatus: "DELIVERED", lastWebhookEventAt: "2026-01-01T00:00:00Z", normalizedType: "BOUNCED", bounceClassification: "HARD_BOUNCE", occurredAt: "2026-01-02T00:00:00Z" });
    assert.equal(result.apply, false);
    assert.equal(result.reason, "terminal_conflict_delivered_vs_bounced");
});

test("terminal conflict: a HARD_BOUNCE (BOUNCED) is never overwritten by a later DELIVERED", () => {
    const result = evaluateRecipientTransition({ currentStatus: "BOUNCED", lastWebhookEventAt: "2026-01-01T00:00:00Z", normalizedType: "DELIVERED", occurredAt: "2026-01-02T00:00:00Z" });
    assert.equal(result.apply, false);
    assert.equal(result.reason, "terminal_conflict_bounced_vs_delivered");
});

// A soft bounce is temporary by nature -- a provider that reports one may
// still legitimately deliver the same message on retry. Fixed after review:
// an earlier version applied BOUNCED for both classifications, which
// combined with the BOUNCED/DELIVERED mutual-exclusivity rule above would
// have permanently blocked that legitimate later DELIVERED. A SOFT_BOUNCE
// must never behave like a terminal outcome.
test("a SOFT_BOUNCE never mutates recipient status at all (treated as non-terminal, like DEFERRED)", () => {
    const result = evaluateRecipientTransition({ currentStatus: "PENDING", lastWebhookEventAt: null, normalizedType: "BOUNCED", bounceClassification: "SOFT_BOUNCE", occurredAt: "2026-01-01T00:00:00Z" });
    assert.equal(result.apply, false);
    assert.equal(result.reason, "soft_bounce_is_not_a_recipient_outcome");
});

test("a SOFT_BOUNCE never blocks a legitimate later DELIVERED for the same recipient", () => {
    // The soft bounce never changed currentStatus away from PENDING/ACCEPTED
    // in the first place (previous test), so the later DELIVERED sees no
    // terminal-conflict at all -- proving the fix end to end, not just that
    // the soft bounce itself is rejected.
    const afterSoftBounce = evaluateRecipientTransition({ currentStatus: "ACCEPTED", lastWebhookEventAt: "2026-01-01T00:00:00Z", normalizedType: "BOUNCED", bounceClassification: "SOFT_BOUNCE", occurredAt: "2026-01-02T00:00:00Z" });
    assert.equal(afterSoftBounce.apply, false);

    const laterDelivered = evaluateRecipientTransition({ currentStatus: "ACCEPTED", lastWebhookEventAt: "2026-01-02T00:00:00Z", normalizedType: "DELIVERED", occurredAt: "2026-01-03T00:00:00Z" });
    assert.equal(laterDelivered.apply, true);
    assert.equal(laterDelivered.nextStatus, "DELIVERED");
});

test("a bounce with no bounceClassification supplied is treated as a real (terminal) BOUNCED -- only an explicit SOFT_BOUNCE gets the non-terminal exemption", () => {
    const result = evaluateRecipientTransition({ currentStatus: "PENDING", lastWebhookEventAt: null, normalizedType: "BOUNCED", occurredAt: "2026-01-01T00:00:00Z" });
    assert.equal(result.apply, true);
    assert.equal(result.nextStatus, "BOUNCED");
});

test("DELIVERED -> COMPLAINED is a legitimate transition (a complaint can occur after delivery)", () => {
    const result = evaluateRecipientTransition({ currentStatus: "DELIVERED", lastWebhookEventAt: "2026-01-01T00:00:00Z", normalizedType: "COMPLAINED", occurredAt: "2026-01-02T00:00:00Z" });
    assert.equal(result.apply, true);
    assert.equal(result.nextStatus, "COMPLAINED");
});

test("BOUNCED -> COMPLAINED is also allowed (complaint supersedes any terminal outcome)", () => {
    const result = evaluateRecipientTransition({ currentStatus: "BOUNCED", lastWebhookEventAt: "2026-01-01T00:00:00Z", normalizedType: "COMPLAINED", occurredAt: "2026-01-02T00:00:00Z" });
    assert.equal(result.apply, true);
});

test("COMPLAINED is final: nothing (including a later DELIVERED or BOUNCED) can supersede it", () => {
    const toDelivered = evaluateRecipientTransition({ currentStatus: "COMPLAINED", lastWebhookEventAt: "2026-01-01T00:00:00Z", normalizedType: "DELIVERED", occurredAt: "2026-01-02T00:00:00Z" });
    assert.equal(toDelivered.apply, false);
    assert.equal(toDelivered.reason, "terminal_conflict_complained_is_final");

    const toBounced = evaluateRecipientTransition({ currentStatus: "COMPLAINED", lastWebhookEventAt: "2026-01-01T00:00:00Z", normalizedType: "BOUNCED", occurredAt: "2026-01-02T00:00:00Z" });
    assert.equal(toBounced.apply, false);
});

test("duplicate webhook: re-applying the same status is an idempotent no-op, not an error", () => {
    const result = evaluateRecipientTransition({ currentStatus: "DELIVERED", lastWebhookEventAt: "2026-01-01T00:00:00Z", normalizedType: "DELIVERED", occurredAt: "2026-01-01T00:00:00Z" });
    assert.equal(result.apply, true);
    assert.equal(result.reason, "idempotent_replay");
});

test("deriveMessageStatus: all recipients delivered -> DELIVERED", () => {
    assert.equal(deriveMessageStatus(["DELIVERED", "DELIVERED"]), "DELIVERED");
});

test("deriveMessageStatus: all recipients bounced -> BOUNCED", () => {
    assert.equal(deriveMessageStatus(["BOUNCED", "BOUNCED"]), "BOUNCED");
});

test("deriveMessageStatus: all recipients complained -> COMPLAINED", () => {
    assert.equal(deriveMessageStatus(["COMPLAINED"]), "COMPLAINED");
});

test("deriveMessageStatus: a mix including at least one delivery -> PARTIALLY_DELIVERED (never flattened to a false certainty)", () => {
    assert.equal(deriveMessageStatus(["DELIVERED", "BOUNCED"]), "PARTIALLY_DELIVERED");
    assert.equal(deriveMessageStatus(["DELIVERED", "PENDING"]), "PARTIALLY_DELIVERED");
});

test("deriveMessageStatus: mixed outcomes with no confirmed delivery yet -> null (not enough information to commit)", () => {
    assert.equal(deriveMessageStatus(["BOUNCED", "PENDING"]), null);
});

test("deriveMessageStatus: CANCELLED recipients are excluded from consideration", () => {
    assert.equal(deriveMessageStatus(["DELIVERED", "CANCELLED"]), "DELIVERED");
});

test("deriveMessageStatus: only CANCELLED recipients -> null", () => {
    assert.equal(deriveMessageStatus(["CANCELLED"]), null);
});
