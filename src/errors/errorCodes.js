// Stable machine-readable error codes with their default HTTP status.
// The response envelope is { success:false, error:{ code, message, details?, requestId } }.
const ERROR_CODES = Object.freeze({
    UNAUTHENTICATED: { status: 401, message: "Missing or invalid internal service token" },
    INVALID_INTERNAL_CONTEXT: { status: 403, message: "Invalid or missing trusted scope headers" },
    VALIDATION_ERROR: { status: 400, message: "Request validation failed" },
    PAYLOAD_TOO_LARGE: { status: 413, message: "Request body exceeds the allowed size" },
    NOT_FOUND: { status: 404, message: "Route not found" },
    CONFLICT: { status: 409, message: "Request conflicts with current state" },
    IDEMPOTENCY_CONFLICT: { status: 409, message: "Idempotency-Key was already used with a different request" },
    UNPROCESSABLE: { status: 422, message: "Request is well-formed but cannot be processed" },
    // Phase 11: a distinct 422 for "every recipient is suppressed" (Phase 10
    // acceptance-time enforcement) -- same HTTP status as UNPROCESSABLE, but
    // a caller (e.g. Notification Service) needs to tell "suppressed" apart
    // from "invalid template data" machine-readably, without sniffing the
    // error message. Never used for template/validation failures.
    SUPPRESSED: { status: 422, message: "Every recipient is suppressed and cannot be sent to" },
    // Phase 13 (SMTP host SSRF / private-network policy): a tenant-supplied
    // SMTP host/IP is prohibited (private/loopback/link-local/metadata) or
    // its port is not on the allowed list. Never leaks WHICH internal IP or
    // CIDR matched -- that detail is logged server-side only.
    SMTP_DESTINATION_NOT_ALLOWED: { status: 422, message: "The configured SMTP destination is not permitted." },
    // Phase 13 (spec §50): a durable, DB-backed abuse throttle -- distinct
    // from PAYLOAD_TOO_LARGE/VALIDATION_ERROR since retrying immediately can
    // never help; the caller must wait for the window to roll over.
    RATE_LIMITED: { status: 429, message: "Rate limit exceeded" },
    // Phase 13 (general per-tenant rate limiting): the admission-time
    // security/abuse throttle on POST /internal/emails -- distinct from
    // RATE_LIMITED (used by the test-send daily cap) so a caller (e.g.
    // Notification Service) can tell "commercial/product-level cap reached"
    // apart from "sending too fast, back off and retry shortly" without
    // sniffing the message. Always retryable -- never confuse with
    // SUPPRESSED, which is permanent.
    EMAIL_RATE_LIMITED: { status: 429, message: "Email sending rate limit exceeded" },
    SERVICE_NOT_READY: { status: 503, message: "Service dependencies are not ready" },
    DATABASE_UNAVAILABLE: { status: 503, message: "Database is unavailable" },
    REDIS_UNAVAILABLE: { status: 503, message: "Redis is unavailable" },
    QUEUE_UNAVAILABLE: { status: 503, message: "Queue infrastructure is unavailable" },
    INTERNAL_ERROR: { status: 500, message: "Unexpected internal error" },
});

module.exports = { ERROR_CODES };
