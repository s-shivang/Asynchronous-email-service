// Nodemailer-backed SMTP provider adapter. This is the ONLY module in the
// service allowed to import nodemailer directly (spec §37: "Nodemailer
// confined to the SMTP provider layer only") -- the executor, worker, and
// everything above it depend solely on provider.interface.js.
const nodemailer = require("nodemailer");
const { normalizeSmtpError } = require("./smtp.errorNormalizer");
const { createTransportCache } = require("./smtp.transportFactory");
const { buildTransportOptions } = require("./smtp.transportFactory");
const { resolveAndValidateSmtpDestination, SmtpDestinationPolicyError } = require("../../security/smtpDestinationPolicy");
const { ProviderError } = require("../provider.errors");

/** Wraps a destination-policy rejection as the SAME normalized signal shape
 * every other provider error uses -- POLICY-classified (see
 * retryClassifier.js's POLICY_TYPES), never retried, never a fabricated
 * network/SMTP error. */
const toPolicyProviderError = (error) => new ProviderError(error.message, { type: "SMTP_DESTINATION_NOT_ALLOWED", cause: error });

// Workstream 4 capability model (shared shape across every provider -- see
// provider.interface.js and providers/resend/resend.adapter.js's own
// CAPABILITIES). Generic SMTP has none of these: no standardized webhook
// channel at all (spec §3), and Nodemailer's per-recipient accept/reject
// happens synchronously in send()'s own return value, never as a
// correlatable provider_message_id-keyed follow-up event.
const CAPABILITIES = Object.freeze({
    supports_webhooks: false,
    supports_delivery_events: false,
    supports_complaints: false,
    supports_bounces: false,
    supports_attachments: true,
    supports_custom_sender: true,
    supports_message_id: true,
});

// Module-level default so callers that don't inject a shared cache (unit
// tests, ad-hoc scripts) still get bounded reuse rather than one transport
// per call; production wiring (worker.role.js) injects one shared instance
// via createProviderRegistry so every message for the same provider config
// reuses the same transport regardless of which job/executor instance runs.
const defaultTransportCache = createTransportCache();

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

/**
 * @param {{ transportCache?: object, env?: object, logger?: object }} [deps]
 * @returns {import("../provider.interface").Provider}
 */
const createSmtpAdapter = ({ transportCache = defaultTransportCache, env, logger } = {}) => {
    const send = async (messageContext) => {
        const { config, from, replyTo, subject, html, text, recipients, providerConfigId, secretFingerprint, attachments = [] } = messageContext;
        // Deliberately OUTSIDE the sendMail try/catch below: a destination-
        // policy rejection here is thrown directly as a ProviderError, never
        // routed through normalizeSmtpError (which expects a raw Nodemailer/
        // network error shape, not a policy decision).
        let transport;
        try {
            transport = await transportCache.getOrCreate({ providerConfigId, config, secretFingerprint });
        } catch (error) {
            if (error instanceof SmtpDestinationPolicyError) throw toPolicyProviderError(error);
            throw error;
        }
        const { to, cc, bcc } = groupRecipients(recipients);

        // Phase 14 (attachments): the canonical model's `getStream()` is
        // resolved to an actual stream HERE, once, immediately before the
        // provider call -- never eagerly at message-context build time, and
        // never buffered into memory whole. A fetch failure (storage
        // temporarily unreachable) surfaces through the SAME try/catch as
        // any other send-time failure below.
        let nodemailerAttachments;
        try {
            nodemailerAttachments = await Promise.all(
                attachments.map(async (attachment) => ({
                    filename: attachment.filename,
                    content: await attachment.getStream(),
                    contentType: attachment.contentType,
                    cid: attachment.contentId || undefined,
                    contentDisposition: attachment.disposition === "INLINE" ? "inline" : "attachment",
                }))
            );
        } catch (error) {
            throw normalizeSmtpError(error);
        }

        let info;
        try {
            info = await transport.sendMail({
                from: from.displayName ? { name: from.displayName, address: from.email } : from.email,
                to,
                cc: cc.length ? cc : undefined,
                bcc: bcc.length ? bcc : undefined,
                replyTo: replyTo || undefined,
                subject,
                html: html || undefined,
                text: text || undefined,
                attachments: nodemailerAttachments.length ? nodemailerAttachments : undefined,
            });
        } catch (error) {
            throw normalizeSmtpError(error);
        }

        const accepted = (info.accepted || []).map((address) => ({ email: typeof address === "string" ? address : address.address }));
        const rejected = (info.rejected || []).map((address) => ({ email: typeof address === "string" ? address : address.address, reason: "rejected_by_provider" }));

        return {
            status: "SUCCESS",
            providerMessageId: info.messageId || null,
            acceptedRecipients: accepted,
            rejectedRecipients: rejected,
            // Bounded, non-secret: never the full transport options or raw
            // SMTP transcript (spec §33).
            safeMetadata: {
                messageId: info.messageId || null,
                responseCode: typeof info.response === "string" ? info.response.slice(0, 3) : null,
                acceptedCount: accepted.length,
                rejectedCount: rejected.length,
            },
        };
    };

    /**
     * Ad-hoc, uncached transport used ONLY for the connection test flow
     * (spec §16): never touches email_messages/email_outbox/
     * email_delivery_attempts/DLQ, and is closed immediately after verify()
     * so it never lingers in the shared cache.
     */
    const testConnection = async (config) => {
        let resolvedAddress;
        try {
            ({ resolvedAddress } = await resolveAndValidateSmtpDestination({ host: config.host, port: config.port, env, logger, context: { flow: "test_connection" } }));
        } catch (error) {
            if (error instanceof SmtpDestinationPolicyError) throw toPolicyProviderError(error);
            throw error;
        }

        const transport = nodemailer.createTransport(buildTransportOptions(config, { resolvedHost: resolvedAddress }));
        try {
            await transport.verify();
            return { success: true };
        } catch (error) {
            throw normalizeSmtpError(error);
        } finally {
            transport.close();
        }
    };

    const normalizeError = (error) => normalizeSmtpError(error);

    const getCapabilities = () => CAPABILITIES;

    return { send, testConnection, normalizeError, getCapabilities };
};

module.exports = { createSmtpAdapter, defaultTransportCache, CAPABILITIES };
