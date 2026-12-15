// SMTP config model, shape validation, and a stable (non-secret) hash used
// for transport-cache keys and secret fingerprinting. No global
// SMTP_USERNAME/PASSWORD env vars exist -- every credential is per tenant
// provider config, decrypted at execution time only (Phase 4 spec §6).
const { z } = require("zod");
const { hashCanonical } = require("../../utils/canonicalJson");
const { fingerprintSecret, isSecretConfigured, EMPTY_SECRET_FINGERPRINT } = require("../../security/secretFingerprint");

// Mailpit dev default (docker-compose.yml): 127.0.0.1:1025, no TLS.
const DEV_DEFAULT = Object.freeze({ host: "127.0.0.1", port: 1025, secure: false });

const smtpConfigSchema = z
    .object({
        host: z.string().trim().min(1, "host is required").max(255),
        port: z.number().int().min(1).max(65535),
        secure: z.boolean().default(false),
        requireTLS: z.boolean().default(false),
        username: z.string().trim().min(1).max(320).optional(),
        password: z.string().min(1).max(1000).optional(),
        connectionTimeoutMs: z.number().int().min(100).max(120000).default(10000),
        greetingTimeoutMs: z.number().int().min(100).max(120000).default(10000),
        socketTimeoutMs: z.number().int().min(100).max(300000).default(30000),
        tls: z
            .object({
                servername: z.string().trim().min(1).max(255).optional(),
                rejectUnauthorized: z.boolean().default(true),
            })
            .strict()
            .optional(),
    })
    .strict()
    .refine((value) => Boolean(value.username) === Boolean(value.password), {
        message: "username and password must both be present or both be absent",
    });

/**
 * @param {unknown} raw
 * @returns {{ ok: true, value: object } | { ok: false, errors: string[] }}
 */
const validateSmtpConfig = (raw) => {
    const result = smtpConfigSchema.safeParse(raw);
    if (!result.success) {
        return { ok: false, errors: result.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`) };
    }
    return { ok: true, value: result.data };
};

// Workstream 4: fingerprintSecret/isSecretConfigured/EMPTY_SECRET_FINGERPRINT
// moved to security/secretFingerprint.js (Phase 13's scheme was never
// actually SMTP-specific -- an API provider's API key needs the exact same
// treatment). Re-exported below under both the old ("password") and neutral
// names so every existing import of this module keeps working unchanged.
const isPasswordConfigured = isSecretConfigured;

/**
 * Stable, non-secret cache key covering EVERY field that affects the actual
 * Nodemailer transport -- deliberately excludes the raw password (never
 * appears in a cache key that could leak into logs/metrics/debug dumps),
 * folding in `secretFingerprint` instead so a credential change alone still
 * invalidates the cache.
 *
 * Phase 13 fix: the previous key only covered
 * host/port/secure/username/secretFingerprint. Every other transport-
 * affecting field (requireTLS, the three timeouts, tls.servername,
 * tls.rejectUnauthorized) was NOT part of the key -- an admin flipping
 * `requireTLS` or `tls.rejectUnauthorized` (a security-sensitive TLS
 * verification setting) after the transport was already cached would keep
 * using the STALE transport until process restart or cache eviction, with
 * the database already reflecting the new, never-applied configuration.
 * Hashing the full canonical (non-secret) config closes this by
 * construction -- any future field added to smtpConfigSchema automatically
 * participates in the key without another manual field list to maintain.
 */
const transportCacheKey = ({ providerConfigId, config, secretFingerprint }) => {
    const { password, ...nonSecretConfig } = config;
    return `${providerConfigId}:${hashCanonical(nonSecretConfig)}:${secretFingerprint}`;
};

module.exports = { smtpConfigSchema, validateSmtpConfig, fingerprintSecret, isPasswordConfigured, EMPTY_SECRET_FINGERPRINT, transportCacheKey, DEV_DEFAULT };
