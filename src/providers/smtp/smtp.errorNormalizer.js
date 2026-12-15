// Maps Nodemailer/SMTP errors to the normalized signal
// src/retry/retryClassifier.js expects: { code?, smtpCode?, type?, ambiguous? }.
// Deliberately NOT "every 5xx is retryable" (spec §29) -- well-known
// permanent SMTP rejections (auth failure, invalid sender, invalid
// recipient) are classified PERMANENT here explicitly, before falling
// through to retryClassifier's generic 5xx-retryable-by-default rule for
// unrecognized codes.
const { ProviderError } = require("../provider.errors");

// A caller (e.g. this file's own send/testConnection callers) may already
// hold an unrelated, fully-classified ProviderError -- e.g. a destination-
// policy rejection (type SMTP_DESTINATION_NOT_ALLOWED), which carries no
// `code`/`responseCode` for this function to sniff. Re-running it through
// the heuristics below would silently downgrade it to an unclassified
// generic error, losing the POLICY classification. Idempotent pass-through
// instead.

const RETRYABLE_NETWORK_CODES = new Set(["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND", "ENETUNREACH", "EPIPE"]);

// 535 = auth credentials rejected; some servers use 530/534 similarly.
const AUTH_FAILURE_SMTP_CODES = new Set([535, 534, 530]);
// 550/551/553/554 commonly carry "no such user"/"relaying denied" -- but the
// SAME codes are also used for a bad/blocked sender depending on server
// vendor, so message-text sniffing decides sender-vs-recipient below.
const RECIPIENT_REJECTION_SMTP_CODES = new Set([550, 551, 553]);
const SENDER_REJECTION_HINT = /(sender|from address|mail from)/i;
const RECIPIENT_REJECTION_HINT = /(recipient|mailbox|rcpt to|user unknown|no such user)/i;

/**
 * @param {Error & { code?: string, responseCode?: number, response?: string, command?: string }} error
 *   Nodemailer's SMTPTransport error shape: `code` is a Node network code OR
 *   one of Nodemailer's own labels (EAUTH, EENVELOPE, ...); `responseCode`
 *   is the numeric SMTP reply code when the server actually replied.
 * @returns {ProviderError}
 */
const normalizeSmtpError = (error) => {
    if (error instanceof ProviderError) return error;

    const message = error?.message || "SMTP send failed";
    const nodeCode = error?.code;
    const smtpCode = typeof error?.responseCode === "number" ? error.responseCode : undefined;
    const responseText = String(error?.response || error?.message || "");

    // Nodemailer's own explicit auth-failure label.
    if (nodeCode === "EAUTH" || (typeof smtpCode === "number" && AUTH_FAILURE_SMTP_CODES.has(smtpCode))) {
        return new ProviderError("SMTP authentication failed", { code: "EAUTH", smtpCode, type: "INVALID_PROVIDER_CONFIG" });
    }

    // Network-level: connection never reached a definitive SMTP exchange,
    // so it is safe to retry (nothing was submitted to the server).
    if (nodeCode && RETRYABLE_NETWORK_CODES.has(nodeCode)) {
        return new ProviderError(message, { code: nodeCode });
    }

    if (typeof smtpCode === "number") {
        // 421/450/451/452: transient per RFC 5321 (mailbox busy, resources,
        // too many recipients, ...) -- explicitly retryable.
        if ([421, 450, 451, 452].includes(smtpCode)) {
            return new ProviderError(message, { smtpCode });
        }
        if (RECIPIENT_REJECTION_SMTP_CODES.has(smtpCode) || smtpCode === 552) {
            if (SENDER_REJECTION_HINT.test(responseText) && !RECIPIENT_REJECTION_HINT.test(responseText)) {
                return new ProviderError(message, { smtpCode, type: "INVALID_SENDER" });
            }
            return new ProviderError(message, { smtpCode, type: "INVALID_RECIPIENT" });
        }
        if (smtpCode === 554) {
            return new ProviderError(message, { smtpCode, type: "INVALID_SENDER" });
        }
        // Any other permanent 5xx not explicitly handled above: let
        // retryClassifier's own 5xx-permanent rule decide (pass smtpCode
        // through without a `type`).
        return new ProviderError(message, { smtpCode });
    }

    // Nodemailer marks a connection that closed mid-transaction (after
    // MAIL/RCPT/DATA was sent but before a final reply arrived) with
    // ECONNECTION or a generic error and no responseCode -- the message may
    // have reached the server. Never guess; surface as ambiguous.
    if (nodeCode === "ECONNECTION" || error?.command === "DATA" || error?.command === ".") {
        return new ProviderError(message, { ambiguous: true, cause: error });
    }

    // Unrecognized signal: let retryClassifier's conservative default
    // (retry, capped by the retry budget) handle it rather than guessing here.
    return new ProviderError(message, { code: nodeCode, cause: error });
};

module.exports = { normalizeSmtpError };
