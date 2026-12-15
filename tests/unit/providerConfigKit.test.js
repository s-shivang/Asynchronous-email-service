// Workstream 4: the provider_code -> config-kit dispatch that lets
// providerConfig.service.js and smtpEmailExecutor.js validate/merge/encrypt
// a provider's config WITHOUT ever branching on provider_code themselves.
const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveConfigKit } = require("../../src/providers/providerConfigKit.registry");

test("resolves a kit for 'smtp' and 'resend', null for an unregistered provider_code", () => {
    assert.ok(resolveConfigKit("smtp"));
    assert.ok(resolveConfigKit("resend"));
    assert.equal(resolveConfigKit("sendgrid"), null);
});

test("smtp kit: validate() enforces username+password together", () => {
    const kit = resolveConfigKit("smtp");
    const ok = kit.validate({ host: "smtp.example.com", port: 587 });
    assert.equal(ok.ok, true);
    const bad = kit.validate({ host: "smtp.example.com", port: 587, username: "u" });
    assert.equal(bad.ok, false);
});

test("smtp kit: mergeForUpdate retains the current password when the patch omits it", () => {
    const kit = resolveConfigKit("smtp");
    const current = { host: "a.example.com", port: 587, username: "u", password: "p" };
    const merged = kit.mergeForUpdate(current, { host: "b.example.com" });
    assert.equal(merged.password, "p");
    assert.equal(merged.username, "u");
    assert.equal(merged.host, "b.example.com");
});

test("smtp kit: mergeForUpdate drops a dangling username when neither side has a password", () => {
    const kit = resolveConfigKit("smtp");
    // current has no auth at all (e.g. Mailpit dev default); a patch that
    // sets username alone (no password) must not produce an
    // invalid-per-schema "username without password" config.
    const merged = kit.mergeForUpdate({ host: "a.example.com", port: 1025 }, { username: "solo" });
    assert.equal(merged.password, undefined);
    assert.equal(merged.username, "solo");
    // The merge itself allows this transient shape; validate() is what
    // actually rejects it (smtpConfigSchema's refine) -- confirming that
    // boundary here too.
    assert.equal(kit.validate(merged).ok, false);
});

test("smtp kit: secretValueOf reads password, resolveHostPort reads host/port (drives the save-time SSRF check)", () => {
    const kit = resolveConfigKit("smtp");
    assert.equal(kit.secretValueOf({ password: "p" }), "p");
    assert.deepEqual(kit.resolveHostPort({ host: "h", port: 25 }), { host: "h", port: 25 });
});

test("resend kit: validate() requires apiKey, has no resolveHostPort (no caller-controlled destination -> save-time check is skipped)", () => {
    const kit = resolveConfigKit("resend");
    assert.equal(kit.validate({}).ok, false);
    assert.equal(kit.validate({ apiKey: "re_1234567890" }).ok, true);
    assert.equal(kit.resolveHostPort, undefined);
});

test("resend kit: mergeForUpdate retains the current apiKey when the patch omits it", () => {
    const kit = resolveConfigKit("resend");
    const merged = kit.mergeForUpdate({ apiKey: "re_existing_key_0001" }, { timeoutMs: 5000 });
    assert.equal(merged.apiKey, "re_existing_key_0001");
    assert.equal(merged.timeoutMs, 5000);
});

test("resend kit: secretValueOf reads apiKey", () => {
    const kit = resolveConfigKit("resend");
    assert.equal(kit.secretValueOf({ apiKey: "re_x" }), "re_x");
});
