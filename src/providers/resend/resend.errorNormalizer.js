// Maps Resend HTTP responses/fetch failures to the normalized signal
// src/retry/retryClassifier.js expects: { httpStatus?, type?, ambiguous? }.
// retryClassifier already treats 429/5xx as retryable and 4xx as permanent
// by default (see classify()'s generic httpStatus branch) -- this file only
// needs to add the handful of EXPLICIT semantic types (invalid credentials,
// invalid sender/recipient) that should be classified even more specifically
// than the generic httpStatus rule would, mirroring smtp.errorNormalizer.js's
// own "explicit cases first, generic fallback last" structure.
const { ProviderError } = require("../provider.errors");

// Resend returns a JSON body shaped like { statusCode, name, message } or
// { name, message } on error (their documented error envelope). `name` is a
// short machine-readable slug -- sniffed case-insensitively since Resend has
// changed exact casing/wording across versions and this must never throw on
// an unrecognized one.
const AUTH_FAILURE_NAMES = /invalid_api_key|missing_api_key|unauthorized|restricted_api_key/i;
const INVALID_SENDER_NAMES = /invalid_from_address|domain_not_verified|from/i;
const INVALID_RECIPIENT_NAMES = /invalid_to_address|invalid_recipient/i;
const VALIDATION_NAMES = /validation_error/i;

/**
 * @param {{ httpStatus: number, body: unknown }} response a completed HTTP
 *   response Resend actually sent back (never called for a network-level failure -- see normalizeResendFetchError below)
 * @returns {ProviderError}
 */
const normalizeResendResponseError = ({ httpStatus, body }) => {
    const name = String(body?.name || "").trim();
    const message = body?.message ? String(body.message) : `Resend API responded ${httpStatus}`;

    if (httpStatus === 401 || httpStatus === 403 || AUTH_FAILURE_NAMES.test(name)) {
        return new ProviderError(message, { httpStatus, type: "INVALID_PROVIDER_CONFIG" });
    }
    if (INVALID_SENDER_NAMES.test(name)) {
        return new ProviderError(message, { httpStatus, type: "INVALID_SENDER" });
    }
    if (INVALID_RECIPIENT_NAMES.test(name)) {
        return new ProviderError(message, { httpStatus, type: "INVALID_RECIPIENT" });
    }
    if (httpStatus === 422 || VALIDATION_NAMES.test(name)) {
        // A malformed request Resend rejected outright (bad payload shape) --
        // not a recipient/sender-specific rejection, but still permanent:
        // retrying the exact same request would fail identically.
        return new ProviderError(message, { httpStatus, type: "INVALID_TEMPLATE" });
    }
    // No explicit type: let retryClassifier's generic httpStatus rule decide
    // (429/5xx retryable, other 4xx permanent).
    return new ProviderError(message, { httpStatus });
};

/**
 * A fetch() call that never got a completed HTTP response at all (DNS
 * failure, connection reset, timeout via AbortController). Whether Resend's
 * API actually received and processed the request before the connection
 * broke is genuinely unknown -- surfaced as ambiguous, same philosophy as
 * smtp.errorNormalizer.js's ECONNECTION/mid-DATA case, never guessed either way.
 * @param {Error} error
 */
const normalizeResendFetchError = (error) => new ProviderError(error?.message || "Resend API request failed", { ambiguous: true, cause: error });

module.exports = { normalizeResendResponseError, normalizeResendFetchError };
