const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { validateSmtpConfig, fingerprintSecret, transportCacheKey } = require("../../src/providers/smtp/smtp.config");

const VALID = { host: "127.0.0.1", port: 1025, secure: false, username: "user", password: "pass" };
const TEST_HMAC_KEY = Buffer.from("a".repeat(64), "hex"); // stand-in for env.SECRET_ENCRYPTION_KEY in tests

test("accepts a minimal valid config and fills in defaults", () => {
    const result = validateSmtpConfig({ host: "127.0.0.1", port: 1025 });
    assert.equal(result.ok, true);
    assert.equal(result.value.secure, false);
    assert.equal(result.value.connectionTimeoutMs, 10000);
});

test("rejects an empty host", () => {
    const result = validateSmtpConfig({ ...VALID, host: "" });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("host")));
});

test("rejects an invalid port", () => {
    for (const port of [0, -1, 70000, 1.5]) {
        const result = validateSmtpConfig({ ...VALID, port });
        assert.equal(result.ok, false, String(port));
    }
});

test("rejects an out-of-range timeout", () => {
    const result = validateSmtpConfig({ ...VALID, connectionTimeoutMs: 999999999 });
    assert.equal(result.ok, false);
});

test("rejects bad boolean coercion (secure must be an actual boolean)", () => {
    const result = validateSmtpConfig({ ...VALID, secure: "true" });
    assert.equal(result.ok, false);
});

test("username without password (or vice versa) is rejected", () => {
    assert.equal(validateSmtpConfig({ host: "h", port: 25, username: "u" }).ok, false);
    assert.equal(validateSmtpConfig({ host: "h", port: 25, password: "p" }).ok, false);
});

test("rejects unknown fields (strict schema)", () => {
    const result = validateSmtpConfig({ ...VALID, smtp_relay_bypass: true });
    assert.equal(result.ok, false);
});

test("fingerprintSecret is stable and never reversible-looking (fixed-length hex)", () => {
    const fp = fingerprintSecret("hunter2", TEST_HMAC_KEY);
    assert.equal(fp, fingerprintSecret("hunter2", TEST_HMAC_KEY));
    assert.notEqual(fp, fingerprintSecret("hunter3", TEST_HMAC_KEY));
    assert.match(fp, /^[0-9a-f]{64}$/);
});

// Phase 13 fix: fingerprintSecret was a PLAIN sha256(password) -- an
// offline dictionary/rainbow-table attack against a low-entropy password was
// possible with DB read access alone, no encryption key needed. Now keyed
// (HMAC-SHA256) so the SAME password fingerprints differently under a
// different key, and matches a well-known plain-sha256 rainbow table for
// NEITHER key.
test("fingerprintSecret requires a key for a non-empty password, and the SAME password fingerprints differently under different keys", () => {
    assert.throws(() => fingerprintSecret("hunter2"), /hmacKey/);
    const otherKey = Buffer.from("b".repeat(64), "hex");
    assert.notEqual(fingerprintSecret("hunter2", TEST_HMAC_KEY), fingerprintSecret("hunter2", otherKey));

    const plainSha256 = crypto.createHash("sha256").update("hunter2", "utf8").digest("hex");
    assert.notEqual(fingerprintSecret("hunter2", TEST_HMAC_KEY), plainSha256, "must not equal a plain (unkeyed) sha256 of the same password -- that would defeat the whole point of keying it");
});

test("fingerprintSecret of an empty password never needs a key (it is a fixed, non-secret constant)", () => {
    assert.equal(fingerprintSecret(""), fingerprintSecret(undefined));
    assert.equal(fingerprintSecret(""), fingerprintSecret("", TEST_HMAC_KEY), "the empty-password case ignores any key passed in -- it is always the same public constant");
});

test("transportCacheKey never embeds the password and changes when the secret fingerprint changes", () => {
    const config = { host: "h", port: 25, secure: false, username: "u" };
    const secretPlaintext = "correct-horse-battery-staple";
    const key1 = transportCacheKey({ providerConfigId: "1", config, secretFingerprint: fingerprintSecret(secretPlaintext, TEST_HMAC_KEY) });
    const key2 = transportCacheKey({ providerConfigId: "1", config, secretFingerprint: fingerprintSecret("something-else", TEST_HMAC_KEY) });
    assert.notEqual(key1, key2);
    assert.equal(key1.includes(secretPlaintext), false);
});

// Phase 13 fix: the cache key previously covered only host/port/secure/
// username/secretFingerprint -- changing any OTHER transport-affecting field
// (requireTLS, the timeouts, tls.servername, tls.rejectUnauthorized) left the
// key unchanged, so a cached Nodemailer transport kept using stale settings
// after an admin update until process restart/eviction. Security-sensitive
// fields (TLS verification) are called out explicitly since a silently-stale
// `rejectUnauthorized: true` masking a config change to `false` (or vice
// versa) is the worst case of this bug.
test("transportCacheKey changes when requireTLS changes, even with host/port/secure/username/fingerprint identical", () => {
    const fp = fingerprintSecret("shared-secret", TEST_HMAC_KEY);
    const base = { host: "h", port: 587, secure: false, username: "u", requireTLS: false };
    const withRequireTLS = { ...base, requireTLS: true };
    assert.notEqual(
        transportCacheKey({ providerConfigId: "1", config: base, secretFingerprint: fp }),
        transportCacheKey({ providerConfigId: "1", config: withRequireTLS, secretFingerprint: fp })
    );
});

test("transportCacheKey changes when tls.rejectUnauthorized changes -- a stale cache must never mask a TLS verification setting change", () => {
    const fp = fingerprintSecret("shared-secret", TEST_HMAC_KEY);
    const base = { host: "h", port: 465, secure: true, tls: { rejectUnauthorized: true } };
    const withRelaxedTls = { host: "h", port: 465, secure: true, tls: { rejectUnauthorized: false } };
    assert.notEqual(
        transportCacheKey({ providerConfigId: "1", config: base, secretFingerprint: fp }),
        transportCacheKey({ providerConfigId: "1", config: withRelaxedTls, secretFingerprint: fp })
    );
});

test("transportCacheKey changes when connection/greeting/socket timeouts or tls.servername change", () => {
    const fp = fingerprintSecret("shared-secret", TEST_HMAC_KEY);
    const base = { host: "h", port: 587, secure: false, connectionTimeoutMs: 10000, greetingTimeoutMs: 10000, socketTimeoutMs: 30000, tls: { servername: "mail.example.com" } };
    const baseKey = transportCacheKey({ providerConfigId: "1", config: base, secretFingerprint: fp });

    assert.notEqual(baseKey, transportCacheKey({ providerConfigId: "1", config: { ...base, connectionTimeoutMs: 20000 }, secretFingerprint: fp }));
    assert.notEqual(baseKey, transportCacheKey({ providerConfigId: "1", config: { ...base, greetingTimeoutMs: 20000 }, secretFingerprint: fp }));
    assert.notEqual(baseKey, transportCacheKey({ providerConfigId: "1", config: { ...base, socketTimeoutMs: 60000 }, secretFingerprint: fp }));
    assert.notEqual(baseKey, transportCacheKey({ providerConfigId: "1", config: { ...base, tls: { servername: "other.example.com" } }, secretFingerprint: fp }));
});

test("transportCacheKey is stable for the identical config (deterministic canonicalization, not key-order-sensitive)", () => {
    const fp = fingerprintSecret("shared-secret", TEST_HMAC_KEY);
    const a = { host: "h", port: 587, secure: false, tls: { servername: "x", rejectUnauthorized: true } };
    const b = { tls: { rejectUnauthorized: true, servername: "x" }, secure: false, port: 587, host: "h" };
    assert.equal(transportCacheKey({ providerConfigId: "1", config: a, secretFingerprint: fp }), transportCacheKey({ providerConfigId: "1", config: b, secretFingerprint: fp }));
});
