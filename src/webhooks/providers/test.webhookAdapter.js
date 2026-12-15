// Deterministic dev/test webhook adapter (spec §7/§62): "a controlled
// internal TEST provider/event fixture is acceptable for automated
// verification... this must be dev/test only." SMTP has no webhook channel
// at all (spec §3) -- this adapter exists purely to exercise the REAL
// ingestion/verification/persistence/processing pipeline end to end without
// needing live SES/Resend/SendGrid credentials.
//
// Registration is gated in providerWebhook.registry.js, not here: this file
// only implements the interface. The registry refuses to hand this adapter
// out at all when NODE_ENV === "production", regardless of catalog/config
// state -- that is the actual production-safety boundary (spec: "do not
// expose an unauthenticated production endpoint for synthetic events").
//
// Verification scheme: HMAC-SHA256 of the raw request body, hex-encoded, in
// the `X-Test-Webhook-Signature` header -- structurally the same shared-
// secret HMAC scheme most real webhook-capable providers (Resend, SendGrid)
// actually use, so this fixture exercises a realistic verification code path,
// not a rubber-stamp "always true" stub.
const crypto = require("crypto");
const { ProviderError } = require("../../providers/provider.errors");

const SIGNATURE_HEADER = "x-test-webhook-signature";

const timingSafeEqualHex = (a, b) => {
    const bufA = Buffer.from(String(a || ""), "hex");
    const bufB = Buffer.from(String(b || ""), "hex");
    if (bufA.length !== bufB.length || bufA.length === 0) return false;
    return crypto.timingSafeEqual(bufA, bufB);
};

const EVENT_TYPE_MAP = {
    delivered: { normalizedType: "DELIVERED", bounceClassification: null },
    hard_bounce: { normalizedType: "BOUNCED", bounceClassification: "HARD_BOUNCE" },
    soft_bounce: { normalizedType: "BOUNCED", bounceClassification: "SOFT_BOUNCE" },
    complaint: { normalizedType: "COMPLAINED", bounceClassification: null },
    deferred: { normalizedType: "DEFERRED", bounceClassification: null },
};

const createTestWebhookAdapter = () => {
    /** @param {{ rawBody: Buffer, headers: Record<string,string> }} request @param {{ webhookSecret: string }} providerConfig */
    const verifyWebhook = ({ rawBody, headers }, { webhookSecret }) => {
        if (!webhookSecret) {
            throw new ProviderError("no webhook secret configured for this provider", { type: "INVALID_PROVIDER_CONFIG" });
        }
        const signature = headers[SIGNATURE_HEADER];
        if (!signature) return false;
        const expected = crypto.createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
        return timingSafeEqualHex(signature, expected);
    };

    /** @param {{ rawBody: Buffer }} request @returns {object[]} raw provider-native events */
    const parseWebhook = ({ rawBody }) => {
        let parsed;
        try {
            parsed = JSON.parse(rawBody.toString("utf8"));
        } catch {
            throw new ProviderError("malformed JSON body", { type: "INVALID_PAYLOAD" });
        }
        const events = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.events) ? parsed.events : [parsed];
        return events;
    };

    /** @param {object} rawEvent @returns {import('../providerWebhook.interface').NormalizedWebhookEvent} */
    const normalizeWebhookEvent = (rawEvent) => {
        const mapping = EVENT_TYPE_MAP[rawEvent?.type] || { normalizedType: "UNKNOWN", bounceClassification: null };
        return {
            externalEventId: rawEvent?.event_id ? String(rawEvent.event_id) : null,
            externalMessageId: rawEvent?.message_id ? String(rawEvent.message_id) : null,
            eventType: String(rawEvent?.type || "unknown"),
            normalizedType: mapping.normalizedType,
            bounceClassification: mapping.bounceClassification,
            recipientEmail: rawEvent?.recipient ? String(rawEvent.recipient).trim() : null,
            occurredAt: rawEvent?.occurred_at || null,
            // Bounded, no secrets by construction (this fixture's payload
            // never carries anything but the fields above) -- still passed
            // through a size cap by the ingestion controller regardless.
            safePayload: { type: rawEvent?.type, event_id: rawEvent?.event_id, message_id: rawEvent?.message_id, recipient: rawEvent?.recipient, occurred_at: rawEvent?.occurred_at, reason: rawEvent?.reason || null },
        };
    };

    const getWebhookCapabilities = () => ({ supports_webhooks: true, supports_delivery_events: true, supports_complaints: true, supports_bounces: true });

    return { verifyWebhook, parseWebhook, normalizeWebhookEvent, getWebhookCapabilities };
};

module.exports = { createTestWebhookAdapter, EVENT_TYPE_MAP, SIGNATURE_HEADER };
