// Multi-key keyring for credentialEncryption.js (Workstream 3: key
// rotation). A keyring is just { keys: Map<keyId, Buffer(32)>, activeKeyId }:
// every NEW encryption uses the key named by activeKeyId; decryption looks up
// whichever key the ciphertext's OWN stored key_id names, so old and new
// records can coexist for the whole duration of a rotation.
//
// Configuration is env-var driven and deliberately NOT prescriptive about
// where the actual key material lives in production (a secrets manager, a
// mounted file, etc. all just end up as env vars by the time this process
// sees them) -- this module only parses/validates whatever loadEnv() handed
// it.
//
// Two supported shapes, in priority order:
//   1. Multi-key: SECRET_ENCRYPTION_KEYS (JSON object, keyId -> 64-hex-char
//      key) + SECRET_ENCRYPTION_ACTIVE_KEY_ID (must be a key present in that
//      object). This is the rotation-capable configuration, e.g.:
//        SECRET_ENCRYPTION_KEYS={"email-kek-2026-01":"<hex>","email-kek-2026-02":"<hex>"}
//        SECRET_ENCRYPTION_ACTIVE_KEY_ID=email-kek-2026-02
//   2. Legacy single-key: SECRET_ENCRYPTION_KEY alone (every deployment
//      before this workstream). Modeled as a one-entry keyring under the
//      fixed id LEGACY_KEY_ID so every existing v1 envelope (which has no
//      key_id of its own) keeps decrypting without any migration step.
const LEGACY_KEY_ID = "default";
const KEY_ID_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;

class KeyringConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = "KeyringConfigError";
    }
}

const toKeyBuffer = (keyId, hex) => {
    if (typeof hex !== "string" || !HEX_KEY_RE.test(hex)) {
        throw new KeyringConfigError(`encryption key "${keyId}" must be 64 hex characters (32 bytes)`);
    }
    return Buffer.from(hex, "hex");
};

/**
 * @param {{ SECRET_ENCRYPTION_KEY?: string, SECRET_ENCRYPTION_KEYS?: string, SECRET_ENCRYPTION_ACTIVE_KEY_ID?: string }} env
 * @returns {{ keys: Map<string, Buffer>, activeKeyId: string }}
 */
const loadEncryptionKeyring = (env) => {
    if (env.SECRET_ENCRYPTION_KEYS || env.SECRET_ENCRYPTION_ACTIVE_KEY_ID) {
        if (!env.SECRET_ENCRYPTION_KEYS || !env.SECRET_ENCRYPTION_ACTIVE_KEY_ID) {
            throw new KeyringConfigError("SECRET_ENCRYPTION_KEYS and SECRET_ENCRYPTION_ACTIVE_KEY_ID must both be set, or neither");
        }
        let parsed;
        try {
            parsed = JSON.parse(env.SECRET_ENCRYPTION_KEYS);
        } catch {
            throw new KeyringConfigError("SECRET_ENCRYPTION_KEYS must be a JSON object of keyId -> 64-hex-char key");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new KeyringConfigError("SECRET_ENCRYPTION_KEYS must be a JSON object of keyId -> 64-hex-char key");
        }
        const entries = Object.entries(parsed);
        if (entries.length === 0) {
            throw new KeyringConfigError("SECRET_ENCRYPTION_KEYS must contain at least one key");
        }
        const keys = new Map();
        for (const [keyId, hex] of entries) {
            if (!KEY_ID_RE.test(keyId)) {
                throw new KeyringConfigError(`encryption key id "${keyId}" is invalid (letters, digits, '_', '.', '-' only, max 100 chars)`);
            }
            keys.set(keyId, toKeyBuffer(keyId, hex));
        }
        const activeKeyId = env.SECRET_ENCRYPTION_ACTIVE_KEY_ID;
        if (!keys.has(activeKeyId)) {
            throw new KeyringConfigError(`SECRET_ENCRYPTION_ACTIVE_KEY_ID "${activeKeyId}" is not present in SECRET_ENCRYPTION_KEYS`);
        }
        return { keys, activeKeyId };
    }

    // Legacy single-key fallback -- every deployment that hasn't opted into
    // rotation yet. env.js still requires SECRET_ENCRYPTION_KEY to exist.
    const keys = new Map([[LEGACY_KEY_ID, toKeyBuffer(LEGACY_KEY_ID, env.SECRET_ENCRYPTION_KEY)]]);
    return { keys, activeKeyId: LEGACY_KEY_ID };
};

module.exports = { loadEncryptionKeyring, KeyringConfigError, LEGACY_KEY_ID };
