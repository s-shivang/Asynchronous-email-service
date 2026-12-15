// Resend webhook adapter (Workstream 4). Resend delivers webhooks signed
// using the Svix scheme (Resend uses Svix as its webhook-delivery
// infrastructure): headers `svix-id` / `svix-timestamp` / `svix-signature`,
// secret in the form "whsec_<base64>". Field names/event shapes below follow
// Resend's public webhook documentation as of this workstream -- confirm
// against a live payload before relying on anything not already covered by
// the automated tests here, and adjust the mapping below if Resend's actual
// wire format has since changed (this file is the ONLY place such a change
// would need to be made -- see providerWebhook.interface.js's boundary).
//
// The webhook_secret this service stores for a Resend provider config is
// EXTERNALLY issued (Resend/Svix generates it when the webhook endpoint is
// created on their side) -- see providerConfig.service.js#setWebhookSecret's
// doc comment for how an operator provides it, as opposed to the
// self-issued secret this service generates for providers it fully controls.
const crypto = require("crypto");
const { ProviderError } = require("../../providers/provider.errors");

const SVIX_ID_HEADER = "svix-id";
const SVIX_TIMESTAMP_HEADER = "svix-timestamp";
const SVIX_SIGNATURE_HEADER = "svix-signature";
const WHSEC_PREFIX = "whsec_";
// Svix's own recommended tolerance window for replay protection.
const TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

/** Resend/Svix's own event-type strings -> this service's canonical shape. */
const EVENT_TYPE_MAP = {
    "email.delivered": { normalizedType: "DELIVERED", bounceClassification: null },
    "email.delivery_delayed": { normalizedType: "DEFERRED", bounceClassification: null },
    "email.complained": { normalizedType: "COMPLAINED", bounceClassification: null },
    "email.bounced": { normalizedType: "BOUNCED", bounceClassification: null }, // classification refined per-event below
};

const timingSafeEqualBuffers = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

/**
 * @param {{ rawBody: Buffer, headers: Record<string,string> }} request
 * @param {{ webhookSecret: string }} providerConfig
 * @returns {boolean}
 */
const verifyWebhook = ({ rawBody, headers }, { webhookSecret }) => {
    if (!webhookSecret) {
        throw new ProviderError("no webhook secret configured for this provider", { type: "INVALID_PROVIDER_CONFIG" });
    }
    const svixId = headers[SVIX_ID_HEADER];
    const svixTimestamp = headers[SVIX_TIMESTAMP_HEADER];
    const svixSignature = headers[SVIX_SIGNATURE_HEADER];
    if (!svixId || !svixTimestamp || !svixSignature) return false;

    const timestampSeconds = Number(svixTimestamp);
    if (!Number.isFinite(timestampSeconds)) return false;
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - timestampSeconds) > TIMESTAMP_TOLERANCE_SECONDS) return false;

    const secretB64 = webhookSecret.startsWith(WHSEC_PREFIX) ? webhookSecret.slice(WHSEC_PREFIX.length) : webhookSecret;
    let secretBytes;
    try {
        secretBytes = Buffer.from(secretB64, "base64");
    } catch {
        return false;
    }
    if (secretBytes.length === 0) return false;

    const signedContent = `${svixId}.${svixTimestamp}.${rawBody.toString("utf8")}`;
    const expected = crypto.createHmac("sha256", secretBytes).update(signedContent).digest();

    // svix-signature carries space-separated "v1,<base64sig>" entries (one
    // per active signing key during a Svix-side rotation) -- valid if ANY of
    // them matches.
    const candidates = String(svixSignature)
        .split(" ")
        .map((entry) => entry.split(",")[1])
        .filter(Boolean);
    for (const candidate of candidates) {
        let candidateBytes;
        try {
            candidateBytes = Buffer.from(candidate, "base64");
        } catch {
            continue;
        }
        if (timingSafeEqualBuffers(candidateBytes, expected)) return true;
    }
    return false;
};

/** @param {{ rawBody: Buffer }} request @returns {object[]} Resend sends exactly one event per delivery, never a batch. */
const parseWebhook = ({ rawBody }) => {
    let parsed;
    try {
        parsed = JSON.parse(rawBody.toString("utf8"));
    } catch {
        throw new ProviderError("malformed JSON body", { type: "INVALID_PAYLOAD" });
    }
    return [parsed];
};

/**
 * Resend's payload shape: { type: "email.bounced", created_at, data: {
 * email_id, to: [string,...], bounce?: { type: "Permanent"|"Transient", ... } } }.
 * @param {object} rawEvent
 * @returns {import('../providerWebhook.interface').NormalizedWebhookEvent}
 */
const normalizeWebhookEvent = (rawEvent) => {
    const type = String(rawEvent?.type || "unknown");
    const data = rawEvent?.data || {};
    const mapping = EVENT_TYPE_MAP[type] || { normalizedType: "UNKNOWN", bounceClassification: null };

    let bounceClassification = mapping.bounceClassification;
    if (mapping.normalizedType === "BOUNCED") {
        // Resend's bounce sub-type (proxied from AWS SES underneath): a
        // "Permanent" bounce is a hard bounce; anything else observed
        // ("Transient", or missing entirely) is treated as soft -- the
        // CONSERVATIVE direction for suppression purposes (deliveryStateMachine.js
        // only auto-suppresses on an explicit HARD_BOUNCE, so an
        // unrecognized/ambiguous bounce sub-type never over-suppresses a
        // recipient on uncertain information).
        const subType = String(data?.bounce?.type || "").toLowerCase();
        bounceClassification = subType.startsWith("perman") ? "HARD_BOUNCE" : "SOFT_BOUNCE";
    }

    const recipient = Array.isArray(data.to) && data.to.length === 1 ? data.to[0] : null;

    return {
        externalEventId: rawEvent?.id ? String(rawEvent.id) : null,
        externalMessageId: data.email_id ? String(data.email_id) : null,
        eventType: type,
        normalizedType: mapping.normalizedType,
        bounceClassification,
        recipientEmail: recipient ? String(recipient).trim() : null,
        occurredAt: rawEvent?.created_at || null,
        // Bounded, redacted: never the full payload verbatim (it could in
        // principle carry more than these fields in a future Resend
        // version) -- only what this service itself has a use for.
        safePayload: {
            type,
            id: rawEvent?.id || null,
            email_id: data.email_id || null,
            to: Array.isArray(data.to) ? data.to.slice(0, 10) : null,
            created_at: rawEvent?.created_at || null,
            bounce_type: data?.bounce?.type || null,
        },
    };
};

const getWebhookCapabilities = () => ({
    supports_webhooks: true,
    supports_delivery_events: true,
    supports_complaints: true,
    supports_bounces: true,
});

/** @returns {import("../providerWebhook.interface").ProviderWebhookAdapter} */
const createResendWebhookAdapter = () => ({ verifyWebhook, parseWebhook, normalizeWebhookEvent, getWebhookCapabilities });

module.exports = { createResendWebhookAdapter, verifyWebhook, parseWebhook, normalizeWebhookEvent, getWebhookCapabilities, EVENT_TYPE_MAP, SVIX_ID_HEADER, SVIX_TIMESTAMP_HEADER, SVIX_SIGNATURE_HEADER };
