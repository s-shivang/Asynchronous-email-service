// Provider-neutral webhook adapter contract (spec §6). Nothing above this
// boundary (the ingestion controller, webhookProcessor.service.js) may
// depend on a provider-specific payload shape or verification scheme --
// SES/Resend/SendGrid conditionals belong ONLY inside each adapter's own
// file under src/webhooks/providers/, never scattered through controllers.
//
// @typedef {Object} RawWebhookRequest
// @property {Buffer} rawBody   the exact bytes received, before any JSON parsing
// @property {Record<string,string>} headers  lower-cased header map
//
// @typedef {Object} NormalizedWebhookEvent
// @property {string|null} externalEventId
// @property {string|null} externalMessageId
// @property {string} eventType            raw provider-native event name (e.g. "Bounce", "delivered")
// @property {"DELIVERED"|"BOUNCED"|"COMPLAINED"|"DEFERRED"|"UNKNOWN"} normalizedType
// @property {"HARD_BOUNCE"|"SOFT_BOUNCE"|null} bounceClassification
// @property {string|null} recipientEmail
// @property {string|null} occurredAt        ISO 8601, the provider's own event timestamp
// @property {object} safePayload            bounded, redacted -- what actually gets persisted (spec §10)

/**
 * @param {unknown} adapter
 * @returns {boolean}
 */
const isValidWebhookAdapter = (adapter) =>
    Boolean(adapter) &&
    typeof adapter.verifyWebhook === "function" &&
    typeof adapter.parseWebhook === "function" &&
    typeof adapter.normalizeWebhookEvent === "function" &&
    typeof adapter.getWebhookCapabilities === "function";

module.exports = { isValidWebhookAdapter };
