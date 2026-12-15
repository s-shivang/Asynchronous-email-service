// Provider-neutral secret fingerprinting -- originally lived inside
// providers/smtp/smtp.config.js (Phase 13 fix) but the scheme has nothing
// SMTP-specific about it: any provider's one secret credential (an SMTP
// password, a Resend/SendGrid API key, a webhook signing secret) can be
// fingerprinted the same way. Workstream 4 (API providers) moved it here so
// providers/resend/... (and any future provider) import it directly rather
// than reaching into providers/smtp/. smtp.config.js re-exports these same
// three names unchanged, so every existing import keeps working.
//
// Fingerprint of a secret value, hex -- never the full config, never
// reversible, never the plaintext itself. Keyed by `hmacKey` (this
// deployment's active encryption key -- see credentialEncryption.js/
// encryptionKeyring.js) so it is unforgeable/unguessable without server-side
// key material, while staying deterministic for the SAME (secret, key) pair,
// which is all this value is ever used for (transport-cache invalidation,
// detecting a credential CHANGE -- never comparing against a guessed
// plaintext).
const crypto = require("crypto");

// Plain (unkeyed) SHA-256 of the empty string -- a fixed, well-known,
// non-secret constant. Only ever used to detect "no secret was set at all"
// (e.g. Mailpit-style no-auth SMTP configs); never used for a REAL secret.
const EMPTY_SECRET_FINGERPRINT = crypto.createHash("sha256").update("", "utf8").digest("hex");

/**
 * @param {string} secret
 * @param {Buffer|string} [hmacKey] required whenever `secret` is non-empty
 */
const fingerprintSecret = (secret, hmacKey) => {
    const value = String(secret || "");
    if (!value) return EMPTY_SECRET_FINGERPRINT;
    if (!hmacKey) throw new Error("fingerprintSecret requires hmacKey for a non-empty secret");
    return crypto.createHmac("sha256", hmacKey).update(value, "utf8").digest("hex");
};

const isSecretConfigured = (secretFingerprint) => secretFingerprint !== EMPTY_SECRET_FINGERPRINT;

module.exports = { fingerprintSecret, isSecretConfigured, EMPTY_SECRET_FINGERPRINT };
