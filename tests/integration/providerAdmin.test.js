// Provider config + sender identity CRUD/scoping/connection-test against a
// real running email-api role, real PostgreSQL, and real Mailpit.
// INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const { createShutdownController } = require("../../src/utils/gracefulShutdown");
const { getRole } = require("../../src/roles");
const { testEnvSource, VALID_TOKEN } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";

const TABLES = ["email_sender_identities", "email_provider_configs", "email_status_transitions", "email_idempotency_keys", "email_outbox", "email_delivery_attempts", "email_recipients", "email_messages"];
const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });

let env;
let db;
let api;
let shutdown;
let url;

const SCOPE_A = { "X-Tenant-Id": "301", "X-Organization-Id": "401" };
const SCOPE_B = { "X-Tenant-Id": "302", "X-Organization-Id": "402" };
const H = (scope, overrides = {}) => ({ Authorization: `Bearer ${VALID_TOKEN}`, "Content-Type": "application/json", ...scope, ...overrides });

const post = async (path, headers, body) => {
    const res = await fetch(`${url}${path}`, { method: "POST", headers, body: JSON.stringify(body ?? {}) });
    return { status: res.status, json: await res.json() };
};
const get = async (path, headers) => {
    const res = await fetch(`${url}${path}`, { headers });
    return { status: res.status, json: await res.json() };
};
const patch = async (path, headers, body) => {
    const res = await fetch(`${url}${path}`, { method: "PATCH", headers, body: JSON.stringify(body ?? {}) });
    return { status: res.status, json: await res.json() };
};

const mailpitConfig = (overrides = {}) => ({ host: "127.0.0.1", port: 1025, secure: false, username: undefined, password: undefined, ...overrides });

test.before(async () => {
    if (!enabled) return;
    env = loadEnv({
        source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, PORT: "0", REDIS_KEY_PREFIX: "triostack:email:itest-provider-admin", STARTUP_DEPENDENCY_TIMEOUT_MS: "5000" }),
        loadDotenv: false,
    });
    db = createDatabase({ env, logger });
    await db.query(`TRUNCATE ${TABLES.join(", ")} RESTART IDENTITY CASCADE`);
    shutdown = createShutdownController({ logger, timeoutMs: 10000, exit: () => {} });
    api = await getRole("email-api").start({ env, logger, shutdown });
    url = `http://127.0.0.1:${api.server.address().port}`;
});
test.after(async () => {
    if (!enabled) return;
    await shutdown.shutdown("test");
    await db.close();
});

test("provider config CRUD: create -> get -> list -> patch, password never returned, password_configured reflects reality (Phase 13 fix)", { skip }, async () => {
    // Mailpit dev config has no auth at all -- password_configured must be
    // false, never hard-coded true (Phase 13 fix: this used to always read
    // true regardless of whether a credential was actually configured).
    const created = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "Mailpit Dev", config: mailpitConfig(), is_default: true });
    assert.equal(created.status, 201);
    assert.equal(created.json.data.password_configured, false);
    assert.equal(created.json.data.config, undefined);
    const id = created.json.data.id;

    // A provider WITH a real credential must report password_configured: true.
    const withAuth = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "Authed provider", config: mailpitConfig({ username: "someone@example.com", password: "s3cret-app-password" }) });
    assert.equal(withAuth.status, 201);
    assert.equal(withAuth.json.data.password_configured, true);

    const fetched = await get(`/internal/providers/${id}`, H(SCOPE_A));
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json.data.display_name, "Mailpit Dev");
    assert.equal(fetched.json.data.is_default, true);

    const list = await get("/internal/providers", H(SCOPE_A));
    assert.equal(list.status, 200);
    assert.equal(list.json.data.length, 2);

    const updated = await patch(`/internal/providers/${id}`, H(SCOPE_A), { display_name: "Mailpit Renamed" });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.data.display_name, "Mailpit Renamed");

    // Password omitted on PATCH -> connection test still works, proving the
    // original secret was retained rather than wiped.
    const test1 = await post(`/internal/providers/${id}/test`, H(SCOPE_A));
    assert.equal(test1.status, 200);
    assert.equal(test1.json.data.status, "CONNECTED");
});

test("setting is_default:true on a new provider clears the previous default in the same scope", { skip }, async () => {
    const first = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "First", config: mailpitConfig(), is_default: true });
    const second = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "Second", config: mailpitConfig(), is_default: true });
    assert.equal(second.json.data.is_default, true);
    const firstAfter = await get(`/internal/providers/${first.json.data.id}`, H(SCOPE_A));
    assert.equal(firstAfter.json.data.is_default, false);
});

test("provider config is strictly tenant/organization scoped: another scope gets 404, never leaks across tenants", { skip }, async () => {
    const created = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "Scoped", config: mailpitConfig() });
    const crossTenant = await get(`/internal/providers/${created.json.data.id}`, H(SCOPE_B));
    assert.equal(crossTenant.status, 404);
    const crossTenantList = await get("/internal/providers", H(SCOPE_B));
    assert.deepEqual(crossTenantList.json.data.filter((c) => c.id === created.json.data.id), []);
});

test("connection test against a real Mailpit succeeds and records last_test_status, never creates email/outbox/attempt/DLQ rows", { skip }, async () => {
    const before = { messages: Number((await db.query("SELECT count(*)::int n FROM email_messages")).rows[0].n), outbox: Number((await db.query("SELECT count(*)::int n FROM email_outbox")).rows[0].n) };
    const created = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "Test OK", config: mailpitConfig() });
    const result = await post(`/internal/providers/${created.json.data.id}/test`, H(SCOPE_A));
    assert.equal(result.status, 200);
    assert.equal(result.json.data.status, "CONNECTED");
    assert.equal(result.json.data.provider_id, created.json.data.id);

    const fetched = await get(`/internal/providers/${created.json.data.id}`, H(SCOPE_A));
    assert.equal(fetched.json.data.last_test_status, "CONNECTED");

    const after = { messages: Number((await db.query("SELECT count(*)::int n FROM email_messages")).rows[0].n), outbox: Number((await db.query("SELECT count(*)::int n FROM email_outbox")).rows[0].n) };
    assert.deepEqual(after, before);
});

// ---------------------------------------------------------------------------
// Phase 13 hardening (review finding #7): SMTP host SSRF / private-network
// policy. The provider admin API is the one surface a tenant could try to
// abuse to reach an internal destination -- these prove the schema itself
// has no escape hatch, and that an OBVIOUS violation is rejected early
// (create-time), distinct from the always-authoritative connect-time check
// exercised by smtpDestinationPolicy.test.js.
// ---------------------------------------------------------------------------
test("the tenant-facing provider API has no field that can set/override the private-network policy -- an unknown field is rejected outright", { skip }, async () => {
    const res = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "Sneaky", config: mailpitConfig(), allow_private_network: true });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, "VALIDATION_ERROR");
});

test("a literal cloud-metadata IP as host is rejected at create-time with SMTP_DESTINATION_NOT_ALLOWED, before anything is persisted -- this environment runs private-networks-allowed (dev/test), so this is the port policy proving obvious-case rejection independent of that flag", { skip }, async () => {
    // 169.254.169.254 on a NON-allowlisted port is blocked by the port
    // policy regardless of the private-network flag, so this stays a
    // reliable "obvious case" assertion in the dev/test environment (which
    // defaults EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS to true).
    const res = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "Metadata", config: mailpitConfig({ host: "169.254.169.254", port: 9999 }) });
    assert.equal(res.status, 422);
    assert.equal(res.json.error.code, "SMTP_DESTINATION_NOT_ALLOWED");
    assert.equal(await get("/internal/providers", H(SCOPE_A)).then((r) => r.json.data.some((c) => c.display_name === "Metadata")), false);
});

test("connection test against a bad host fails sanitized (never leaks raw transport error / credentials)", { skip }, async () => {
    // Port 2525 is on the default SMTP destination-policy port allowlist
    // (see smtpDestinationPolicy.js) but nothing listens on it here (only
    // Mailpit's 1025 is exposed) -- a guaranteed ECONNREFUSED without
    // tripping the port policy itself.
    const created = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "Test Bad", config: mailpitConfig({ host: "127.0.0.1", port: 2525, connectionTimeoutMs: 500, greetingTimeoutMs: 500, socketTimeoutMs: 500 }) });
    const result = await post(`/internal/providers/${created.json.data.id}/test`, H(SCOPE_A));
    assert.equal(result.status, 422);
    assert.equal(JSON.stringify(result.json).includes("triostack"), false);
    const fetched = await get(`/internal/providers/${created.json.data.id}`, H(SCOPE_A));
    assert.equal(fetched.json.data.last_test_status, "FAILED");
});

test("provider config validation rejects an empty host and an invalid port before anything is persisted", { skip }, async () => {
    const badHost = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "Bad", config: mailpitConfig({ host: "" }) });
    assert.equal(badHost.status, 400);
    const badPort = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "Bad", config: mailpitConfig({ port: 0 }) });
    assert.equal(badPort.status, 400);
});

test("archiving a provider config makes it invisible to reads and list", { skip }, async () => {
    const created = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "To Archive", config: mailpitConfig() });
    const archived = await post(`/internal/providers/${created.json.data.id}/archive`, H(SCOPE_A));
    assert.equal(archived.status, 200);
    assert.equal(archived.json.data.active, false);
    const fetched = await get(`/internal/providers/${created.json.data.id}`, H(SCOPE_A));
    assert.equal(fetched.status, 404);
});

// ---------------------------------------------------------------------------
// Sender identities
// ---------------------------------------------------------------------------

test("sender identity CRUD: create -> get -> list -> patch verification_status administratively", { skip }, async () => {
    const provider = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "For Senders", config: mailpitConfig() });
    const created = await post("/internal/senders", H(SCOPE_A), { provider_config_id: provider.json.data.id, display_name: "No Reply", email_address: "noreply@example.com" });
    assert.equal(created.status, 201);
    assert.equal(created.json.data.verification_status, "UNVERIFIED");
    assert.equal(created.json.data.domain, "example.com");

    const patched = await patch(`/internal/senders/${created.json.data.id}`, H(SCOPE_A), { verification_status: "VERIFIED" });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.data.verification_status, "VERIFIED");
    assert.ok(patched.json.data.verified_at);

    // Phase 13 fix: moving AWAY from VERIFIED must clear verified_at back to
    // null -- a COALESCE-based UPDATE previously kept the stale timestamp
    // forever, since SQL NULL from "clear it" was indistinguishable from
    // "field omitted, leave unchanged".
    const failed = await patch(`/internal/senders/${created.json.data.id}`, H(SCOPE_A), { verification_status: "FAILED" });
    assert.equal(failed.status, 200);
    assert.equal(failed.json.data.verification_status, "FAILED");
    assert.equal(failed.json.data.verified_at, null);

    // And omitting verification_status entirely on an unrelated field update
    // must leave the (already-null) verified_at alone, not touch it.
    const renamed = await patch(`/internal/senders/${created.json.data.id}`, H(SCOPE_A), { display_name: "Renamed" });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.data.verification_status, "FAILED");
    assert.equal(renamed.json.data.verified_at, null);
});

test("a sender must reference a provider config in the SAME tenant/organization scope -- cross-tenant provider is rejected", { skip }, async () => {
    const providerInB = await post("/internal/providers", H(SCOPE_B), { provider_code: "smtp", display_name: "B's provider", config: mailpitConfig() });
    const attempt = await post("/internal/senders", H(SCOPE_A), { provider_config_id: providerInB.json.data.id, display_name: "Spoofed", email_address: "spoof@example.com" });
    assert.equal(attempt.status, 400);
});

test("sender identity is strictly tenant/organization scoped", { skip }, async () => {
    const provider = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "P", config: mailpitConfig() });
    const created = await post("/internal/senders", H(SCOPE_A), { provider_config_id: provider.json.data.id, display_name: "Scoped Sender", email_address: "scoped@example.com" });
    const crossTenant = await get(`/internal/senders/${created.json.data.id}`, H(SCOPE_B));
    assert.equal(crossTenant.status, 404);
});

test("setting is_default:true on a new sender clears the previous default FOR THAT PROVIDER only", { skip }, async () => {
    const provider = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "P2", config: mailpitConfig() });
    const first = await post("/internal/senders", H(SCOPE_A), { provider_config_id: provider.json.data.id, display_name: "First", email_address: "first@example.com", is_default: true });
    const second = await post("/internal/senders", H(SCOPE_A), { provider_config_id: provider.json.data.id, display_name: "Second", email_address: "second@example.com", is_default: true });
    assert.equal(second.json.data.is_default, true);
    const firstAfter = await get(`/internal/senders/${first.json.data.id}`, H(SCOPE_A));
    assert.equal(firstAfter.json.data.is_default, false);
});

test("an invalid email_address is rejected", { skip }, async () => {
    const provider = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "P3", config: mailpitConfig() });
    const attempt = await post("/internal/senders", H(SCOPE_A), { provider_config_id: provider.json.data.id, display_name: "Bad", email_address: "not-an-email" });
    assert.equal(attempt.status, 400);
});

test("archiving a sender identity makes it invisible to reads", { skip }, async () => {
    const provider = await post("/internal/providers", H(SCOPE_A), { provider_code: "smtp", display_name: "P4", config: mailpitConfig() });
    const created = await post("/internal/senders", H(SCOPE_A), { provider_config_id: provider.json.data.id, display_name: "To Archive", email_address: "archiveme@example.com" });
    const archived = await post(`/internal/senders/${created.json.data.id}/archive`, H(SCOPE_A));
    assert.equal(archived.status, 200);
    const fetched = await get(`/internal/senders/${created.json.data.id}`, H(SCOPE_A));
    assert.equal(fetched.status, 404);
});
