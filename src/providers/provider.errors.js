// Normalized error shape every provider adapter throws instead of a raw
// provider/library exception, so retry/retryClassifier.js always receives
// the same signal shape regardless of which provider produced it.
class ProviderError extends Error {
    /**
     * @param {string} message
     * @param {{ code?: string, smtpCode?: number, httpStatus?: number, type?: string, ambiguous?: boolean, cause?: unknown }} [options]
     */
    constructor(message, { code, smtpCode, httpStatus, type, ambiguous, cause } = {}) {
        super(message);
        this.name = "ProviderError";
        this.code = code;
        this.smtpCode = smtpCode;
        this.httpStatus = httpStatus;
        this.type = type;
        this.ambiguous = Boolean(ambiguous);
        if (cause !== undefined) this.cause = cause;
    }

    /** The subset retryClassifier.js's classify() reads. */
    toNormalizedError() {
        return { code: this.code, smtpCode: this.smtpCode, httpStatus: this.httpStatus, type: this.type, ambiguous: this.ambiguous, message: this.message };
    }
}

class ProviderConfigurationError extends ProviderError {
    constructor(message, options = {}) {
        super(message, { ...options, type: options.type || "INVALID_PROVIDER_CONFIG" });
        this.name = "ProviderConfigurationError";
    }
}

module.exports = { ProviderError, ProviderConfigurationError };
