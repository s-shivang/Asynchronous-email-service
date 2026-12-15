// Resend provider adapter (Workstream 4: first real API provider, following
// SMTP). Satisfies the SAME provider-neutral contract as smtp.adapter.js
// (provider.interface.js) -- nothing above this boundary (executor, worker,
// retry classification) knows or cares that this adapter speaks HTTPS/JSON
// to api.resend.com instead of SMTP. Uses Node's built-in fetch (engines
// requires Node >=20) rather than adding an SDK dependency, mirroring this
// service's existing minimal-dependency stance.
const { validateResendConfig, RESEND_API_BASE_URL } = require("./resend.config");
const { normalizeResendResponseError, normalizeResendFetchError } = require("./resend.errorNormalizer");
const { ProviderError } = require("../provider.errors");

// Workstream 4 capability model (shared shape across every provider -- see
// provider.interface.js): explicit, queryable facts about what THIS provider
// can do, so nothing above this boundary ever needs an `if (providerCode ===
// "resend")` branch to decide whether to attempt e.g. a custom From address.
const CAPABILITIES = Object.freeze({
    supports_webhooks: true,
    supports_delivery_events: true,
    supports_complaints: true,
    supports_bounces: true,
    supports_attachments: true,
    supports_custom_sender: true,
    supports_message_id: true,
});

const groupRecipients = (recipients) => {
    const to = [];
    const cc = [];
    const bcc = [];
    for (const recipient of recipients) {
        if (recipient.type === "CC") cc.push(recipient.email);
        else if (recipient.type === "BCC") bcc.push(recipient.email);
        else to.push(recipient.email);
    }
    return { to, cc, bcc };
};

const formatFrom = (from) => (from.displayName ? `${from.displayName} <${from.email}>` : from.email);

/**
 * One fetch with a bounded timeout (AbortController), translating both
 * "got a response" and "never got a response" failure modes into the two
 * distinct ProviderError shapes normalizeResendResponseError/
 * normalizeResendFetchError expect -- callers never see a raw fetch()
 * rejection or an un-normalized non-2xx response.
 * @param {{ fetchImpl: typeof fetch, apiKey: string, timeoutMs: number, path: string, method: string, body?: object }} options
 */
const resendRequest = async ({ fetchImpl, apiKey, timeoutMs, path, method, body, idempotencyKey }) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
        response = await fetchImpl(`${RESEND_API_BASE_URL}${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
                ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: controller.signal,
        });
    } catch (error) {
        throw normalizeResendFetchError(error);
    } finally {
        clearTimeout(timer);
    }

    let json = null;
    try {
        const text = await response.text();
        json = text ? JSON.parse(text) : null;
    } catch {
        // Non-JSON body (rare, e.g. an upstream proxy error page) -- fall
        // through with json === null; the normalizer copes with a missing body.
    }

    if (!response.ok) {
        throw normalizeResendResponseError({ httpStatus: response.status, body: json });
    }
    return json;
};

/**
 * @param {{ env?: object, logger?: object, fetchImpl?: typeof fetch }} [deps]
 *   fetchImpl  injectable for tests; defaults to the global fetch (Node >=20).
 * @returns {import("../provider.interface").Provider}
 */
const createResendAdapter = ({ env, logger, fetchImpl = fetch } = {}) => {
    const send = async (messageContext) => {
        const { config, from, replyTo, subject, html, text, recipients, emailId, attachments = [] } = messageContext;
        const validated = validateResendConfig(config);
        if (!validated.ok) {
            throw new ProviderError(`stored Resend config is invalid: ${validated.errors.join("; ")}`, { type: "INVALID_PROVIDER_CONFIG" });
        }
        const { apiKey, timeoutMs } = validated.value;
        const { to, cc, bcc } = groupRecipients(recipients);

        // Same lazy, once, never-buffered-whole convention as
        // smtp.adapter.js's own attachment handling -- getStream() is
        // resolved to actual bytes HERE, immediately before the API call.
        let resendAttachments;
        try {
            resendAttachments = await Promise.all(
                attachments.map(async (attachment) => {
                    const stream = await attachment.getStream();
                    const chunks = [];
                    for await (const chunk of stream) chunks.push(chunk);
                    return {
                        filename: attachment.filename,
                        content: Buffer.concat(chunks).toString("base64"),
                        ...(attachment.contentId ? { content_id: attachment.contentId } : {}),
                    };
                })
            );
        } catch (error) {
            throw normalizeResendFetchError(error);
        }

        const body = {
            from: formatFrom(from),
            to,
            ...(cc.length ? { cc } : {}),
            ...(bcc.length ? { bcc } : {}),
            ...(replyTo ? { reply_to: replyTo } : {}),
            subject,
            ...(html ? { html } : {}),
            ...(text ? { text } : {}),
            ...(resendAttachments.length ? { attachments: resendAttachments } : {}),
        };

        // Idempotency-Key scoped to this specific email -- a defense-in-depth
        // safety net against an accidental double-send at the HTTP layer
        // (the outbox/executor's own AMBIGUOUS/DELIVERY_UNKNOWN handling
        // already never auto-resends after a lost response; this just means
        // Resend itself also refuses to double-accept the SAME emailId twice
        // if a resend somehow were attempted).
        const result = await resendRequest({ fetchImpl, apiKey, timeoutMs, path: "/emails", method: "POST", body, idempotencyKey: emailId });

        return {
            status: "SUCCESS",
            providerMessageId: result?.id || null,
            // Resend's synchronous response is whole-message accept/reject
            // (no per-recipient result at send time, unlike SMTP) -- a 2xx
            // here means every listed recipient was accepted for delivery;
            // per-recipient DELIVERED/BOUNCED/COMPLAINED outcomes arrive
            // later, exclusively via webhooks.
            acceptedRecipients: recipients.map((recipient) => ({ email: recipient.email })),
            rejectedRecipients: [],
            safeMetadata: { messageId: result?.id || null, acceptedCount: recipients.length, rejectedCount: 0 },
        };
    };

    /** No dedicated "verify credentials" endpoint in Resend's API -- listing domains requires a valid key and sends nothing, so it doubles as a connectivity/credential check. */
    const testConnection = async (config) => {
        const validated = validateResendConfig(config);
        if (!validated.ok) {
            throw new ProviderError(`stored Resend config is invalid: ${validated.errors.join("; ")}`, { type: "INVALID_PROVIDER_CONFIG" });
        }
        const { apiKey, timeoutMs } = validated.value;
        await resendRequest({ fetchImpl, apiKey, timeoutMs, path: "/domains", method: "GET" });
        return { success: true };
    };

    const normalizeError = (error) => (error instanceof ProviderError ? error : normalizeResendFetchError(error));

    const getCapabilities = () => CAPABILITIES;

    return { send, testConnection, normalizeError, getCapabilities };
};

module.exports = { createResendAdapter, CAPABILITIES };
