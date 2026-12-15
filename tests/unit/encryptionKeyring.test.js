const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEncryptionKeyring, KeyringConfigError, LEGACY_KEY_ID } = require("../../src/security/encryptionKeyring");

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);

test("falls back to a single-key keyring under LEGACY_KEY_ID when no multi-key config is present", () => {
    const keyring = loadEncryptionKeyring({ SECRET_ENCRYPTION_KEY: KEY_A });
    assert.equal(keyring.activeKeyId, LEGACY_KEY_ID);
    assert.deepEqual([...keyring.keys.keys()], [LEGACY_KEY_ID]);
    assert.equal(keyring.keys.get(LEGACY_KEY_ID).toString("hex"), KEY_A);
});

test("parses a multi-key keyring and honors the configured active key id", () => {
    const keyring = loadEncryptionKeyring({
        SECRET_ENCRYPTION_KEY: KEY_A,
        SECRET_ENCRYPTION_KEYS: JSON.stringify({ "email-kek-2026-01": KEY_A, "email-kek-2026-02": KEY_B }),
        SECRET_ENCRYPTION_ACTIVE_KEY_ID: "email-kek-2026-02",
    });
    assert.equal(keyring.activeKeyId, "email-kek-2026-02");
    assert.equal(keyring.keys.size, 2);
    assert.equal(keyring.keys.get("email-kek-2026-01").toString("hex"), KEY_A);
    assert.equal(keyring.keys.get("email-kek-2026-02").toString("hex"), KEY_B);
});

test("rejects SECRET_ENCRYPTION_KEYS without a matching SECRET_ENCRYPTION_ACTIVE_KEY_ID", () => {
    assert.throws(() => loadEncryptionKeyring({ SECRET_ENCRYPTION_KEY: KEY_A, SECRET_ENCRYPTION_KEYS: JSON.stringify({ k1: KEY_A }) }), KeyringConfigError);
});

test("rejects an active key id that is not present in the keyring", () => {
    assert.throws(
        () =>
            loadEncryptionKeyring({
                SECRET_ENCRYPTION_KEY: KEY_A,
                SECRET_ENCRYPTION_KEYS: JSON.stringify({ "email-kek-2026-01": KEY_A }),
                SECRET_ENCRYPTION_ACTIVE_KEY_ID: "email-kek-2026-99",
            }),
        KeyringConfigError
    );
});

test("rejects malformed JSON in SECRET_ENCRYPTION_KEYS", () => {
    assert.throws(() => loadEncryptionKeyring({ SECRET_ENCRYPTION_KEY: KEY_A, SECRET_ENCRYPTION_KEYS: "not json", SECRET_ENCRYPTION_ACTIVE_KEY_ID: "x" }), KeyringConfigError);
});

test("rejects a key that is not 64 hex characters", () => {
    assert.throws(
        () =>
            loadEncryptionKeyring({
                SECRET_ENCRYPTION_KEY: KEY_A,
                SECRET_ENCRYPTION_KEYS: JSON.stringify({ "email-kek-2026-01": "too-short" }),
                SECRET_ENCRYPTION_ACTIVE_KEY_ID: "email-kek-2026-01",
            }),
        KeyringConfigError
    );
});

test("rejects an invalid key id shape", () => {
    assert.throws(
        () =>
            loadEncryptionKeyring({
                SECRET_ENCRYPTION_KEY: KEY_A,
                SECRET_ENCRYPTION_KEYS: JSON.stringify({ "bad id with spaces": KEY_A }),
                SECRET_ENCRYPTION_ACTIVE_KEY_ID: "bad id with spaces",
            }),
        KeyringConfigError
    );
});
