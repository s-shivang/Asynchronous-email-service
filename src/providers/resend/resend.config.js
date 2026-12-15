// Resend config model + shape validation (Workstream 4: first real API
// provider). Mirrors providers/smtp/smtp.config.js's shape (a schema +
// validate() + a fingerprintable secret) but the config itself is trivial
// compared to SMTP: one bearer API key, no host/port/TLS -- Resend is a
// single fixed HTTPS endpoint (api.resend.com), never a caller-supplied
// destination, so none of smtp.config.js's SSRF-adjacent concerns apply here.
const { z } = require("zod");

const RESEND_API_BASE_URL = "https://api.resend.com";

const resendConfigSchema = z
    .object({
        // Resend API keys are opaque bearer tokens (typically "re_..."), not
        // fixed-length -- validated only for a sane byte-length range so an
        // obviously-wrong paste (empty, or a whole curl command) fails fast.
        apiKey: z.string().trim().min(10, "apiKey looks too short to be a real Resend API key").max(500),
        timeoutMs: z.number().int().min(100).max(120000).default(10000),
    })
    .strict();

/**
 * @param {unknown} raw
 * @returns {{ ok: true, value: object } | { ok: false, errors: string[] }}
 */
const validateResendConfig = (raw) => {
    const result = resendConfigSchema.safeParse(raw);
    if (!result.success) {
        return { ok: false, errors: result.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`) };
    }
    return { ok: true, value: result.data };
};

module.exports = { resendConfigSchema, validateResendConfig, RESEND_API_BASE_URL };
