// Config-kit adapter for provider_code "resend" -- see
// providers/providerConfigKit.registry.js. Mirrors smtp.configKit.js's
// shape exactly; the only real difference is which field is "the secret"
// (apiKey here, password for SMTP).
const { validateResendConfig } = require("./resend.config");

const validate = (raw) => validateResendConfig(raw);

const secretValueOf = (config) => config.apiKey;

/** PATCH semantics: apiKey omitted -> retains the CURRENT (already-decrypted) key. */
const mergeForUpdate = (current, patch) => {
    const merged = { ...current, ...patch };
    if (!merged.apiKey) merged.apiKey = current.apiKey;
    return merged;
};

module.exports = { validate, secretValueOf, mergeForUpdate };
