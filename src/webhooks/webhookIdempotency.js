// Idempotency identity for inbound webhook events (spec §11). Provider
// webhooks are at-least-once by nature -- the SAME logical event may arrive
// any number of times, and processing must be safe every time.
const crypto = require("crypto");

/**
 * @param {{ providerCode: string, externalEventId: string|null, eventType: string,
 *           externalMessageId: string|null, recipientEmail: string|null, occurredAt: string|null }} input
 * @returns {string} sha256 hex -- stable for the SAME logical event, always populated
 *   (never conditional on external_event_id being present).
 */
const fingerprintEvent = ({ providerCode, externalEventId, eventType, externalMessageId, recipientEmail, occurredAt }) => {
    // Preferred identity: the provider's own event id, which is unique per
    // real-world occurrence for every webhook-capable provider that supplies
    // one (SES message ids inside SNS notifications, Resend/SendGrid event
    // ids, ...).
    if (externalEventId) {
        return crypto.createHash("sha256").update(`${providerCode}:event:${externalEventId}`, "utf8").digest("hex");
    }
    // Fallback (spec §11: "derive deterministic fingerprint from immutable
    // event fields... document the fallback carefully"): a provider that
    // supplies no stable event id of its own still supplies a message id +
    // event type + recipient + timestamp, and those together identify one
    // real occurrence. Two GENUINELY DIFFERENT events for the same
    // message/recipient/type at the exact same provider-reported instant
    // are indistinguishable under this fallback and collapse into one
    // processed event -- an accepted, documented limitation of providers
    // that don't give a stable id, not a correctness bug for providers that do.
    const basis = `${providerCode}:fallback:${eventType}:${externalMessageId || ""}:${(recipientEmail || "").toLowerCase()}:${occurredAt || ""}`;
    return crypto.createHash("sha256").update(basis, "utf8").digest("hex");
};

module.exports = { fingerprintEvent };
