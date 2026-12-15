// Config-kit adapter for provider_code "smtp" -- see
// providers/providerConfigKit.registry.js for why this exists: it is the
// ONE place providerConfig.service.js's create/update/decrypt paths are
// allowed to depend on a provider-specific config shape, keyed by
// provider_code through the registry rather than an `if (providerCode ===
// "smtp")` scattered through the service itself.
const { validateSmtpConfig } = require("./smtp.config");

const validate = (raw) => validateSmtpConfig(raw);

/** The one field secret_fingerprint/encryption are computed over. */
const secretValueOf = (config) => config.password;

/**
 * PATCH semantics (spec §8): password omitted -> retains the CURRENT
 * (already-decrypted) password; username omitted alongside an omitted
 * password is dropped entirely rather than left dangling (smtpConfigSchema
 * requires username+password together or neither).
 */
const mergeForUpdate = (current, patch) => {
    const merged = { ...current, ...patch };
    if (!merged.password) merged.password = current.password;
    if (!merged.username) delete merged.username;
    return merged;
};

/**
 * SMTP is the one provider kind whose config carries a caller-supplied
 * network destination (spec: SSRF policy, smtpDestinationPolicy.js) -- the
 * service calls this (when present) to decide whether a save-time
 * destination check applies at all; a kit with no `resolveHostPort` (e.g.
 * resend.configKit.js) means "this provider has no caller-controlled
 * destination, skip the check entirely" rather than the service ever asking
 * `if (providerCode === "smtp")`.
 */
const resolveHostPort = (value) => ({ host: value.host, port: value.port });

module.exports = { validate, secretValueOf, mergeForUpdate, resolveHostPort };
