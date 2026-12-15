const test = require("node:test");
const assert = require("node:assert/strict");
const { createCredentialEncryption, CredentialDecryptionError } = require("../../src/security/credentialEncryption");
const { LEGACY_KEY_ID } = require("../../src/security/encryptionKeyring");

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);

const keyringOf = (entries, activeKeyId) => ({ keys: new Map(entries), activeKeyId });

test("round-trips plaintext through encrypt -> decrypt", () => {
    const { encrypt, decrypt } = createCredentialEncryption(KEY_A);
    const plaintext = JSON.stringify({ host: "smtp.example.com", password: "s3cret!" });
    const envelope = encrypt(plaintext);
    assert.equal(decrypt(envelope), plaintext);
});

test("encrypting the same plaintext twice never produces the same ciphertext (random IV every call)", () => {
    const { encrypt } = createCredentialEncryption(KEY_A);
    const a = encrypt("hunter2");
    const b = encrypt("hunter2");
    assert.notEqual(a, b);
    assert.notEqual(JSON.parse(a).iv, JSON.parse(b).iv);
    assert.notEqual(JSON.parse(a).ciphertext, JSON.parse(b).ciphertext);
});

test("the stored envelope never contains the plaintext substring", () => {
    const { encrypt } = createCredentialEncryption(KEY_A);
    const envelope = encrypt("very-secret-password-12345");
    assert.equal(envelope.includes("very-secret-password-12345"), false);
});

test("decrypting with the wrong key fails generically (no oracle for wrong-key vs tampered)", () => {
    const a = createCredentialEncryption(KEY_A);
    const b = createCredentialEncryption(KEY_B);
    const envelope = a.encrypt("payload");
    assert.throws(() => b.decrypt(envelope), CredentialDecryptionError);
});

test("a tampered ciphertext fails authentication (GCM tag mismatch) rather than decrypting to garbage silently", () => {
    const { encrypt, decrypt } = createCredentialEncryption(KEY_A);
    const envelope = JSON.parse(encrypt("payload"));
    const tampered = Buffer.from(envelope.ciphertext, "base64");
    tampered[0] ^= 0xff;
    envelope.ciphertext = tampered.toString("base64");
    assert.throws(() => decrypt(JSON.stringify(envelope)), CredentialDecryptionError);
});

test("a tampered auth tag is rejected", () => {
    const { encrypt, decrypt } = createCredentialEncryption(KEY_A);
    const envelope = JSON.parse(encrypt("payload"));
    const tag = Buffer.from(envelope.tag, "base64");
    tag[0] ^= 0xff;
    envelope.tag = tag.toString("base64");
    assert.throws(() => decrypt(JSON.stringify(envelope)), CredentialDecryptionError);
});

test("a malformed envelope is rejected generically, never throws a raw parse error", () => {
    const { decrypt } = createCredentialEncryption(KEY_A);
    assert.throws(() => decrypt("not json"), CredentialDecryptionError);
    assert.throws(() => decrypt(JSON.stringify({ v: 1 })), CredentialDecryptionError);
    assert.throws(() => decrypt(JSON.stringify({ v: 2, iv: "x", tag: "y", ciphertext: "z" })), CredentialDecryptionError);
});

test("rejects a key that is not 64 hex characters", () => {
    assert.throws(() => createCredentialEncryption("too-short"), /64 hex characters/);
    assert.throws(() => createCredentialEncryption("g".repeat(64)), /64 hex characters/);
});

test("encrypt() rejects a non-string plaintext (never silently stringifies a secret)", () => {
    const { encrypt } = createCredentialEncryption(KEY_A);
    assert.throws(() => encrypt({ password: "x" }), TypeError);
});

// --- Workstream 3: keyring / rotation support -----------------------------

test("a raw hex string is treated as a single-key keyring under LEGACY_KEY_ID (back-compat)", () => {
    const { encrypt, keyIdOf } = createCredentialEncryption(KEY_A);
    assert.equal(keyIdOf(encrypt("secret")), LEGACY_KEY_ID);
});

test("encrypt() always uses the keyring's active key, and the envelope records which one", () => {
    const keyring = keyringOf(
        [
            ["email-kek-2026-01", Buffer.from(KEY_A, "hex")],
            ["email-kek-2026-02", Buffer.from(KEY_B, "hex")],
        ],
        "email-kek-2026-02"
    );
    const { encrypt, keyIdOf } = createCredentialEncryption(keyring);
    const envelope = encrypt("secret");
    assert.equal(keyIdOf(envelope), "email-kek-2026-02");
    assert.equal(JSON.parse(envelope).v, 2);
});

test("decrypt() locates the correct key by the envelope's own key id, so old and new records coexist", () => {
    const keyring = keyringOf(
        [
            ["email-kek-2026-01", Buffer.from(KEY_A, "hex")],
            ["email-kek-2026-02", Buffer.from(KEY_B, "hex")],
        ],
        "email-kek-2026-02"
    );
    const oldRing = createCredentialEncryption(keyringOf([["email-kek-2026-01", Buffer.from(KEY_A, "hex")]], "email-kek-2026-01"));
    const oldEnvelope = oldRing.encrypt("old-secret");

    const { encrypt, decrypt } = createCredentialEncryption(keyring);
    const newEnvelope = encrypt("new-secret");

    assert.equal(decrypt(oldEnvelope), "old-secret");
    assert.equal(decrypt(newEnvelope), "new-secret");
});

test("a legacy v1 envelope (no key id) still decrypts against LEGACY_KEY_ID", () => {
    // Simulates a row encrypted before this workstream existed.
    const legacy = createCredentialEncryption(KEY_A);
    const v1Envelope = JSON.parse(legacy.encrypt("secret"));
    // Force it back to the pre-rotation shape (no v2 keyId field).
    delete v1Envelope.keyId;
    v1Envelope.v = 1;

    const keyring = keyringOf([[LEGACY_KEY_ID, Buffer.from(KEY_A, "hex")], ["email-kek-2026-02", Buffer.from(KEY_B, "hex")]], "email-kek-2026-02");
    const { decrypt, keyIdOf } = createCredentialEncryption(keyring);
    assert.equal(decrypt(JSON.stringify(v1Envelope)), "secret");
    assert.equal(keyIdOf(JSON.stringify(v1Envelope)), LEGACY_KEY_ID);
});

test("decrypt() fails generically when the envelope names a key id absent from this keyring", () => {
    const producer = createCredentialEncryption(keyringOf([["email-kek-2026-01", Buffer.from(KEY_A, "hex")]], "email-kek-2026-01"));
    const envelope = producer.encrypt("secret");

    const consumer = createCredentialEncryption(keyringOf([["email-kek-2026-02", Buffer.from(KEY_B, "hex")]], "email-kek-2026-02"));
    assert.throws(() => consumer.decrypt(envelope), CredentialDecryptionError);
});

test("keyIdOf() never throws, returning null for unparseable input (safe for a bulk rotation scan)", () => {
    const { keyIdOf } = createCredentialEncryption(KEY_A);
    assert.equal(keyIdOf("not json"), null);
    assert.equal(keyIdOf(JSON.stringify({ v: 3 })), null);
    assert.equal(keyIdOf(JSON.stringify({ v: 2, keyId: 42 })), null);
});
