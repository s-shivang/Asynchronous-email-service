const { ERROR_CODES } = require("./errorCodes");

class AppError extends Error {
    /**
     * @param {keyof typeof ERROR_CODES} code
     * @param {string} [message] client-safe message (defaults per code)
     * @param {{ status?: number, details?: Array<{path?:string, header?:string, message:string}>, cause?: unknown }} [options]
     */
    constructor(code, message, { status, details, cause, retryAfterSeconds } = {}) {
        const definition = ERROR_CODES[code] || ERROR_CODES.INTERNAL_ERROR;
        super(message || definition.message);
        this.name = "AppError";
        this.code = ERROR_CODES[code] ? code : "INTERNAL_ERROR";
        this.status = status || definition.status;
        this.details = Array.isArray(details) ? details : [];
        if (cause !== undefined) this.cause = cause;
        // Transport-level only (never part of the JSON body) -- errorHandler.middleware.js
        // turns this into a real Retry-After header for a temporary/retryable
        // condition (rate limiting). Never set for a PERMANENT condition like SUPPRESSED.
        this.retryAfterSeconds = retryAfterSeconds ?? null;
    }

    static unauthenticated(message) {
        return new AppError("UNAUTHENTICATED", message);
    }

    static invalidInternalContext(details, message) {
        return new AppError("INVALID_INTERNAL_CONTEXT", message, { details });
    }

    static validation(message, details) {
        return new AppError("VALIDATION_ERROR", message, { details });
    }

    static notFound(message) {
        return new AppError("NOT_FOUND", message);
    }

    static conflict(message, details) {
        return new AppError("CONFLICT", message, { details });
    }

    static idempotencyConflict(message) {
        return new AppError("IDEMPOTENCY_CONFLICT", message);
    }

    static unprocessable(message, details) {
        return new AppError("UNPROCESSABLE", message, { details });
    }

    static suppressed(message, details) {
        return new AppError("SUPPRESSED", message, { details });
    }

    static smtpDestinationNotAllowed(message) {
        return new AppError("SMTP_DESTINATION_NOT_ALLOWED", message);
    }

    static rateLimited(message) {
        return new AppError("RATE_LIMITED", message);
    }

    /**
     * General per-tenant admission rate limiting (Phase 13, security/abuse
     * throttle -- NOT a commercial quota). Always temporary/retryable --
     * never mix with suppressed() (permanent).
     */
    static emailRateLimited(message, { retryAfterSeconds } = {}) {
        return new AppError("EMAIL_RATE_LIMITED", message, { retryAfterSeconds });
    }

    static notReady(message) {
        return new AppError("SERVICE_NOT_READY", message);
    }

    static internal(cause) {
        return new AppError("INTERNAL_ERROR", undefined, { cause });
    }

    toResponse(requestId) {
        return {
            success: false,
            error: {
                code: this.code,
                message: this.message,
                ...(this.details.length ? { details: this.details } : {}),
                ...(requestId ? { requestId } : {}),
            },
        };
    }
}

const isAppError = (error) => error instanceof AppError;

module.exports = { AppError, isAppError };
