// Nodemailer-backed SMTP adapter. Confined to the SMTP layer so workers and
// executors never import nodemailer directly. Uses the centralized server-side
// sender identity (SMTP_FROM_EMAIL / SMTP_FROM_NAME) and never trusts
// client-supplied From addresses.
const { normalizeSmtpError } = require("./smtp.errorNormalizer");
const { createSmtpTransport } = require("./smtp.transportFactory");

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
 * @param {{ env: object, transport?: object }} deps
 */
const createSmtpAdapter = ({ env, transport = createSmtpTransport({ env }) }) => {
    const from = {
        email: env.SMTP_FROM_EMAIL,
        displayName: env.SMTP_FROM_NAME,
    };

    const send = async ({ replyTo, subject, html, text, recipients }) => {
        const transporter = transport.get();
        const { to, cc, bcc } = groupRecipients(recipients);

        let info;
        try {
            info = await transporter.sendMail({
                from: from.displayName ? { name: from.displayName, address: from.email } : from.email,
                to,
                cc: cc.length ? cc : undefined,
                bcc: bcc.length ? bcc : undefined,
                replyTo: replyTo || undefined,
                subject,
                html: html || undefined,
                text: text || undefined,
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
            // Bounded, non-secret metadata only (never raw SMTP transcripts or credentials).
            safeMetadata: {
                messageId: info.messageId || null,
                responseCode: typeof info.response === "string" ? info.response.slice(0, 3) : null,
                acceptedCount: accepted.length,
                rejectedCount: rejected.length,
            },
        };
    };

    const normalizeError = (error) => normalizeSmtpError(error);

    return { send, normalizeError };
};

module.exports = { createSmtpAdapter };
