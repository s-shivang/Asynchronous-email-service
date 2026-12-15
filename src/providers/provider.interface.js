// Provider-neutral contract every adapter (SMTP; Resend as of Workstream 4;
// SES/SendGrid remain future work) must satisfy. Nothing above this
// boundary (worker, queue processor, outbox publisher, controllers) may
// depend on a provider-specific shape -- see docs/phase-4-smtp-provider.md
// "Provider architecture".
//
// @typedef {Object} ProviderCapabilities  explicit, queryable facts about
//   what a provider can do -- see smtp.adapter.js/resend.adapter.js's own
//   CAPABILITIES constants. Never branch business logic on provider_code;
//   branch on a capability instead (or, for genuinely provider-specific
//   behavior, keep it inside that provider's own adapter/config-kit file).
// @property {boolean} supports_webhooks          has a webhook channel at all
// @property {boolean} supports_delivery_events    webhook reports DELIVERED
// @property {boolean} supports_complaints         webhook reports COMPLAINED
// @property {boolean} supports_bounces            webhook reports BOUNCED
// @property {boolean} supports_attachments        send() accepts CanonicalAttachment[]
// @property {boolean} supports_custom_sender      arbitrary From, not a fixed/verified-only sender
// @property {boolean} supports_message_id         send() returns a providerMessageId usable for webhook correlation
//
// @typedef {Object} MessageContext
// @property {{ host?, port?, secure?, ... }} config decrypted provider config (never logged)
// @property {{ email: string, displayName?: string }} from resolved sender identity
// @property {string} [replyTo]
// @property {string} subject
// @property {string|null} html
// @property {string|null} text
// @property {Array<{ email: string, type: "TO"|"CC"|"BCC" }>} recipients
// @property {string} emailId  for correlation only, never sent to the provider
// @property {Array<CanonicalAttachment>} attachments  Phase 14 -- provider-neutral;
//   an SES/Resend adapter translates the SAME shape into its own API format.
//   Binaries are never persisted in PostgreSQL -- `getStream()` fetches
//   content from the trusted document/storage service at send time, once,
//   lazily (never eagerly buffered by the executor).
//
// @typedef {Object} CanonicalAttachment
// @property {string} filename          already sanitized (see filenameSanitizer.js)
// @property {string} contentType
// @property {number} sizeBytes
// @property {"ATTACHMENT"|"INLINE"} disposition
// @property {string|null} contentId    set (and required) for INLINE
// @property {() => Promise<import("stream").Readable>} getStream
//
// @typedef {Object} SendResult
// @property {"SUCCESS"|"AMBIGUOUS"} status  a provider NEVER returns a
//   permanent/retryable failure here -- those are thrown as ProviderError
//   (see provider.errors.js) so every adapter has one place normalizeError()
//   is applied
// @property {string} [providerMessageId]
// @property {Array<{ email: string }>} acceptedRecipients
// @property {Array<{ email: string, reason?: string }>} rejectedRecipients
// @property {object} [safeMetadata] bounded, non-secret (see smtp.adapter.js)

/**
 * @param {unknown} provider
 * @returns {boolean}
 */
const isValidProvider = (provider) =>
    Boolean(provider) &&
    typeof provider.send === "function" &&
    typeof provider.testConnection === "function" &&
    typeof provider.normalizeError === "function" &&
    typeof provider.getCapabilities === "function";

module.exports = { isValidProvider };
