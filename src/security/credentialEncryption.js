// AES-256-GCM authenticated encryption for provider credentials at rest
// (Phase 4 spec §7-9). Workstream 3 (key rotation): the single fixed key of
// V1 is replaced by a *keyring* (src/security/encryptionKeyring.js) -- a map
// of keyId -> 32-byte key plus one designated activeKeyId. Every NEW
// encryption uses the active key and records which key it used; decrypt()
// looks the key up by whatever id the envelope itself names, so old and new
// ciphertexts coexist safely for the whole duration of a rotation.
//
// Envelope shape (what actually gets stored, JSON-serialized into
// email_provider_configs.encrypted_config / webhook_secret_encrypted):
//   v1 (legacy, pre-rotation): { v: 1, iv, tag, ciphertext }
//   v2 (current):              { v: 2, keyId, iv, tag, ciphertext }
// A v1 envelope has no keyId of its own -- it is treated as if it used
// LEGACY_KEY_ID, which is exactly the id encryptionKeyring.js gives the
// single SECRET_ENCRYPTION_KEY when no multi-key keyring is configured, so
// every pre-existing row keeps decrypting with no migration required before
// a rotation script ever runs.
//
// Properties required by the spec and enforced here:
//   - authenticated encryption (GCM tag) -- tampering is detected, never
//     silently decrypted into garbage
//   - a fresh random IV every call -- two encryptions of the same plaintext
//     never produce the same ciphertext
//   - key length is validated once, at construction (fail fast, not on first use)
//   - decrypt() never leaks WHY it failed (wrong key vs. tampered vs.
//     malformed envelope vs. unknown keyId all raise the same generic error)
//     and never logs plaintext or key material
const crypto = require("crypto");
const { LEGACY_KEY_ID } = require("./encryptionKeyring");

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12; // GCM-recommended nonce size
const KEY_BYTES = 32;
const ENVELOPE_VERSION = 2;

class CredentialDecryptionError extends Error {
    constructor(message = "credential could not be decrypted") {
        super(message);
        this.name = "CredentialDecryptionError";
    }
}

/** Accepts either a keyring ({ keys: Map, activeKeyId }) or (back-compat / tests) a raw 64-hex-char key string, treated as a single-entry keyring under LEGACY_KEY_ID. */
const normalizeKeyring = (keyringOrHex) => {
    if (typeof keyringOrHex === "string") {
        if (!/^[0-9a-fA-F]{64}$/.test(keyringOrHex)) {
            throw new Error("SECRET_ENCRYPTION_KEY must be 64 hex characters (32 bytes)");
        }
        return { keys: new Map([[LEGACY_KEY_ID, Buffer.from(keyringOrHex, "hex")]]), activeKeyId: LEGACY_KEY_ID };
    }
    if (!keyringOrHex || !(keyringOrHex.keys instanceof Map) || typeof keyringOrHex.activeKeyId !== "string") {
        throw new Error("credentialEncryption requires a keyring ({ keys: Map, activeKeyId }) or a 64-hex-char key string");
    }
    return keyringOrHex;
};

/**
 * @param {{ keys: Map<string, Buffer>, activeKeyId: string } | string} keyringOrHex
 * @returns {{ encrypt: (plaintext: string) => string, decrypt: (envelopeJson: string) => string, keyIdOf: (envelopeJson: string) => string|null }}
 */
const createCredentialEncryption = (keyringOrHex) => {
    const { keys, activeKeyId } = normalizeKeyring(keyringOrHex);
    for (const [keyId, key] of keys) {
        if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
            throw new Error(`encryption key "${keyId}" must decode to ${KEY_BYTES} bytes`);
        }
    }
    if (!keys.has(activeKeyId)) {
        throw new Error(`activeKeyId "${activeKeyId}" is not present in the keyring`);
    }

    /**
     * @param {string} plaintext
     * @returns {string} JSON-serialized envelope, safe to persist
     */
    const encrypt = (plaintext) => {
        if (typeof plaintext !== "string") {
            throw new TypeError("credential plaintext must be a string");
        }
        const key = keys.get(activeKeyId);
        const iv = crypto.randomBytes(IV_BYTES);
        const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
        const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
        const tag = cipher.getAuthTag();
        return JSON.stringify({
            v: ENVELOPE_VERSION,
            keyId: activeKeyId,
            iv: iv.toString("base64"),
            tag: tag.toString("base64"),
            ciphertext: ciphertext.toString("base64"),
        });
    };

    /**
     * @param {string} envelopeJson as produced by encrypt()
     * @returns {string} plaintext
     * @throws {CredentialDecryptionError} on any failure -- wrong/missing
     *   key, tampered ciphertext/tag, or a malformed envelope are
     *   indistinguishable to the caller
     */
    const decrypt = (envelopeJson) => {
        try {
            const envelope = typeof envelopeJson === "string" ? JSON.parse(envelopeJson) : envelopeJson;
            if (!envelope || (envelope.v !== 1 && envelope.v !== 2) || typeof envelope.iv !== "string" || typeof envelope.tag !== "string" || typeof envelope.ciphertext !== "string") {
                throw new Error("malformed envelope");
            }
            const keyId = envelope.v === 2 ? envelope.keyId : LEGACY_KEY_ID;
            if (typeof keyId !== "string") throw new Error("malformed envelope");
            const key = keys.get(keyId);
            if (!key) throw new Error("unknown key id");

            const iv = Buffer.from(envelope.iv, "base64");
            const tag = Buffer.from(envelope.tag, "base64");
            const ciphertext = Buffer.from(envelope.ciphertext, "base64");
            if (iv.length !== IV_BYTES) throw new Error("malformed iv");

            const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
            decipher.setAuthTag(tag);
            const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
            return plaintext.toString("utf8");
        } catch {
            // Deliberately generic: never reveal whether the key was
            // wrong/unknown, the tag failed to verify, or the envelope was malformed.
            throw new CredentialDecryptionError();
        }
    };

    /**
     * Non-throwing bookkeeping helper for the rotation script: which key
     * (falling back to LEGACY_KEY_ID for a v1 envelope) a stored envelope
     * currently uses, without decrypting it. Returns null for anything
     * unparseable rather than throwing -- callers doing a bulk scan should
     * not have one malformed row abort the whole pass.
     * @param {string} envelopeJson
     * @returns {string|null}
     */
    const keyIdOf = (envelopeJson) => {
        try {
            const envelope = typeof envelopeJson === "string" ? JSON.parse(envelopeJson) : envelopeJson;
            if (!envelope || (envelope.v !== 1 && envelope.v !== 2)) return null;
            if (envelope.v === 1) return LEGACY_KEY_ID;
            return typeof envelope.keyId === "string" ? envelope.keyId : null;
        } catch {
            return null;
        }
    };

    return { encrypt, decrypt, keyIdOf, activeKeyId };
};

module.exports = { createCredentialEncryption, CredentialDecryptionError, ENVELOPE_VERSION };
