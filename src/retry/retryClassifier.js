// Centralized error -> retry-class mapping (docs/architecture.md §9,
// Phase 3 spec §15-22). Operates on a NORMALIZED error signal, not raw
// provider exceptions -- a Phase 4 provider adapter is expected to translate
// its own errors (Nodemailer/SMTP responses, HTTP client errors) into this
// shape before calling classify(). The Phase 3 test executor bypasses this
// module entirely by returning an already-classified outcome directly (see
// src/execution/phase3TestExecutor.js); classify() is exercised on its own
// by unit tests using synthetic normalized errors, ready for Phase 4 to call.
//
// @typedef {Object} NormalizedError
// @property {string}  [code]        Node/network error code: ETIMEDOUT, ECONNRESET,
//                                    ECONNREFUSED, EAI_AGAIN, ENOTFOUND, ENETUNREACH, EPIPE
// @property {number}  [smtpCode]    SMTP reply code (421/450/451/452 retryable; 550-554 permanent)
// @property {number}  [httpStatus]  provider HTTP status (429/5xx retryable; 4xx permanent)
// @property {string}  [type]        explicit semantic type, see PERMANENT_TYPES/POLICY_TYPES
// @property {boolean} [ambiguous]   provider may have accepted the work but the response was lost

const RETRYABLE_NETWORK_CODES = new Set(["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND", "ENETUNREACH", "EPIPE"]);
const RETRYABLE_SMTP_CODES = new Set([421, 450, 451, 452]);
// Well-known permanent SMTP rejections (mailbox unavailable, transaction
// failed, ...). Any other 5xx SMTP code not explicitly retryable also falls
// through to the 5xx-permanent branch below.
const PERMANENT_SMTP_CODES = new Set([550, 551, 552, 553, 554]);

const PERMANENT_TYPES = new Set(["INVALID_RECIPIENT", "INVALID_SENDER", "INVALID_TEMPLATE", "INVALID_PROVIDER_CONFIG"]);
const POLICY_TYPES = new Set(["SUPPRESSED_RECIPIENT", "INVALID_TENANT_SCOPE", "UNAUTHORIZED_RAW_SEND", "SENDER_NOT_ALLOWED", "SMTP_DESTINATION_NOT_ALLOWED"]);

/**
 * @param {NormalizedError} [error]
 * @returns {{ errorClass: "RETRYABLE"|"PERMANENT"|"AMBIGUOUS"|"POLICY", retryable: boolean }}
 */
const classify = (error = {}) => {
    const { code, smtpCode, httpStatus, type, ambiguous } = error;

    if (ambiguous === true) return { errorClass: "AMBIGUOUS", retryable: false };
    if (type && POLICY_TYPES.has(type)) return { errorClass: "POLICY", retryable: false };
    if (type && PERMANENT_TYPES.has(type)) return { errorClass: "PERMANENT", retryable: false };

    if (code && RETRYABLE_NETWORK_CODES.has(code)) return { errorClass: "RETRYABLE", retryable: true };

    if (typeof smtpCode === "number") {
        if (RETRYABLE_SMTP_CODES.has(smtpCode)) return { errorClass: "RETRYABLE", retryable: true };
        if (PERMANENT_SMTP_CODES.has(smtpCode) || (smtpCode >= 500 && smtpCode < 600)) return { errorClass: "PERMANENT", retryable: false };
    }

    if (typeof httpStatus === "number") {
        if (httpStatus === 429) return { errorClass: "RETRYABLE", retryable: true };
        if (httpStatus >= 500 && httpStatus < 600) return { errorClass: "RETRYABLE", retryable: true };
        if (httpStatus >= 400 && httpStatus < 500) return { errorClass: "PERMANENT", retryable: false };
    }

    // Unrecognized/unclassified signal: retry conservatively rather than
    // terminally failing on an error we don't understand -- the retry
    // schedule still caps this at EMAIL_RETRY_MAX_ATTEMPTS, so an unknown
    // but genuinely permanent problem still reaches FAILED_TERMINAL/DLQ,
    // just not on the first attempt.
    return { errorClass: "RETRYABLE", retryable: true };
};

module.exports = { classify, RETRYABLE_NETWORK_CODES, RETRYABLE_SMTP_CODES, PERMANENT_SMTP_CODES, PERMANENT_TYPES, POLICY_TYPES };
