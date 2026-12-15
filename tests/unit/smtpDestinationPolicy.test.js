// Phase 13 hardening (review finding #7: SMTP host SSRF / private-network
// policy). Pure logic tests -- no real DNS/network -- using an injectable
// `lookup` so hostname-resolution scenarios (including "mixed public and
// private addresses") are deterministic.
const test = require("node:test");
const assert = require("node:assert/strict");
const {
    isProhibitedIp,
    isProhibitedIpv4,
    isProhibitedIpv6,
    isAllowlisted,
    effectiveAllowPrivateNetworks,
    assertPortAllowed,
    resolveAndValidateSmtpDestination,
    SmtpDestinationPolicyError,
} = require("../../src/security/smtpDestinationPolicy");

const logger = { warn: () => {}, info: () => {}, error: () => {} };

// ---------------------------------------------------------------------------
// IPv4
// ---------------------------------------------------------------------------
test("IPv4: every listed prohibited range is blocked, including the cloud-metadata address", () => {
    const prohibited = ["0.0.0.0", "10.0.0.1", "10.255.255.255", "100.64.0.1", "127.0.0.1", "127.255.255.254", "169.254.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.5", "192.168.1.1", "198.18.0.1", "224.0.0.1", "240.0.0.1"];
    for (const ip of prohibited) assert.equal(isProhibitedIpv4(ip), true, ip);
});

test("IPv4: ordinary public addresses are not blocked", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "142.250.80.78", "203.0.114.5"]) {
        assert.equal(isProhibitedIpv4(ip), false, ip);
    }
});

// ---------------------------------------------------------------------------
// IPv6
// ---------------------------------------------------------------------------
test("IPv6: loopback, unspecified, unique-local, link-local, and multicast are blocked", () => {
    for (const ip of ["::1", "::", "fc00::1", "fd12:3456:789a::1", "fe80::1", "fe80::1234:5678:9abc:def0", "ff02::1"]) {
        assert.equal(isProhibitedIpv6(ip), true, ip);
    }
});

test("IPv6: an ordinary public address is not blocked", () => {
    assert.equal(isProhibitedIpv6("2001:4860:4860::8888"), false); // Google public DNS
});

test("IPv6: IPv4-mapped addresses are evaluated against the IPv4 policy, not just the IPv6 ranges (string-contains is not sufficient)", () => {
    assert.equal(isProhibitedIpv6("::ffff:127.0.0.1"), true);
    assert.equal(isProhibitedIpv6("::ffff:10.0.0.5"), true); // would NOT match any IPv6 CIDR above
    assert.equal(isProhibitedIpv6("::ffff:8.8.8.8"), false);
    // Fully-expanded canonical form of the same address must agree.
    assert.equal(isProhibitedIpv6("0:0:0:0:0:ffff:7f00:1"), true);
});

test("isProhibitedIp dispatches by IP version and fails closed on non-IP input", () => {
    assert.equal(isProhibitedIp("127.0.0.1"), true);
    assert.equal(isProhibitedIp("::1"), true);
    assert.equal(isProhibitedIp("8.8.8.8"), false);
    assert.equal(isProhibitedIp("not-an-ip-at-all"), true);
});

// ---------------------------------------------------------------------------
// Allowlist (platform-controlled)
// ---------------------------------------------------------------------------
test("allowlist: an exact IP entry and a CIDR entry both permit an otherwise-prohibited address", () => {
    assert.equal(isAllowlisted("10.50.1.20", ["10.50.1.20"]), true);
    assert.equal(isAllowlisted("10.50.1.21", ["10.50.1.20/32"]), false);
    assert.equal(isAllowlisted("10.50.1.21", ["10.50.1.0/24"]), true);
    assert.equal(isAllowlisted("10.99.0.1", ["10.50.1.0/24"]), false);
});

test("allowlist: empty or malformed entries never grant access", () => {
    assert.equal(isAllowlisted("10.50.1.20", []), false);
    assert.equal(isAllowlisted("10.50.1.20", ["not-an-ip/40"]), false);
});

// ---------------------------------------------------------------------------
// Environment policy: production is stricter than the env var alone
// ---------------------------------------------------------------------------
test("no env at all (bare/test caller) -> permissive (private networks allowed)", () => {
    assert.equal(effectiveAllowPrivateNetworks(undefined), true);
});

test("development + EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS=true -> allowed", () => {
    assert.equal(effectiveAllowPrivateNetworks({ NODE_ENV: "development", EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS: true }), true);
});

test("production + EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS=false -> denied (normal SaaS behavior)", () => {
    assert.equal(effectiveAllowPrivateNetworks({ NODE_ENV: "production", EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS: false }), false);
});

test("production + EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS=true is STILL denied -- production overrides the flag, tenant config can never flip this", () => {
    assert.equal(effectiveAllowPrivateNetworks({ NODE_ENV: "production", EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS: true }), false);
});

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------
test("default port allowlist accepts standard SMTP ports and Mailpit's dev port, rejects an arbitrary port", () => {
    for (const port of [25, 465, 587, 2525, 1025]) assert.doesNotThrow(() => assertPortAllowed(port, undefined));
    assert.throws(() => assertPortAllowed(6379, undefined), SmtpDestinationPolicyError);
});

test("a custom EMAIL_SMTP_ALLOWED_PORTS restricts to exactly the configured set", () => {
    const env = { EMAIL_SMTP_ALLOWED_PORTS: "2525" };
    assert.doesNotThrow(() => assertPortAllowed(2525, env));
    assert.throws(() => assertPortAllowed(587, env), SmtpDestinationPolicyError);
});

// ---------------------------------------------------------------------------
// resolveAndValidateSmtpDestination -- full flow with an injected `lookup`
// ---------------------------------------------------------------------------
const lookupReturning = (...addresses) => async () => addresses.map((address) => ({ address }));

test("a hostname resolving to a public IP only -> allowed (default env: production)", async () => {
    const result = await resolveAndValidateSmtpDestination({ host: "smtp.example.com", port: 587, env: { NODE_ENV: "production" }, logger, lookup: lookupReturning("142.250.80.78") });
    assert.equal(result.resolvedAddress, "142.250.80.78");
    assert.equal(result.hostname, "smtp.example.com");
});

test("127.0.0.1 (literal) is blocked in production", async () => {
    await assert.rejects(resolveAndValidateSmtpDestination({ host: "127.0.0.1", port: 1025, env: { NODE_ENV: "production", EMAIL_SMTP_ALLOWED_PORTS: "1025" }, logger }), SmtpDestinationPolicyError);
});

test("localhost resolving to 127.0.0.1 is blocked in production", async () => {
    await assert.rejects(
        resolveAndValidateSmtpDestination({ host: "localhost", port: 1025, env: { NODE_ENV: "production", EMAIL_SMTP_ALLOWED_PORTS: "1025" }, logger, lookup: lookupReturning("127.0.0.1") }),
        SmtpDestinationPolicyError
    );
});

test("10.x.x.x / 172.16.x.x / 192.168.x.x / 169.254.169.254 / ::1 / fc00::/7 are all blocked in production", async () => {
    const cases = ["10.1.2.3", "172.16.5.5", "192.168.0.10", "169.254.169.254", "::1", "fc00::abcd"];
    for (const address of cases) {
        await assert.rejects(
            resolveAndValidateSmtpDestination({ host: "internal.example.com", port: 587, env: { NODE_ENV: "production" }, logger, lookup: lookupReturning(address) }),
            SmtpDestinationPolicyError,
            address
        );
    }
});

test("an IPv4-mapped loopback address returned by DNS is blocked in production", async () => {
    await assert.rejects(
        resolveAndValidateSmtpDestination({ host: "sneaky.example.com", port: 587, env: { NODE_ENV: "production" }, logger, lookup: lookupReturning("::ffff:127.0.0.1") }),
        SmtpDestinationPolicyError
    );
});

test("a hostname resolving ONLY to a private IP is blocked", async () => {
    await assert.rejects(resolveAndValidateSmtpDestination({ host: "internal-only.example.com", port: 587, env: { NODE_ENV: "production" }, logger, lookup: lookupReturning("10.0.0.5") }), SmtpDestinationPolicyError);
});

test("a hostname resolving to a MIX of public and private addresses is rejected entirely -- never silently picks the safe one", async () => {
    await assert.rejects(
        resolveAndValidateSmtpDestination({ host: "mixed.example.com", port: 587, env: { NODE_ENV: "production" }, logger, lookup: lookupReturning("8.8.8.8", "10.0.0.5") }),
        SmtpDestinationPolicyError
    );
    // Order must not matter.
    await assert.rejects(
        resolveAndValidateSmtpDestination({ host: "mixed.example.com", port: 587, env: { NODE_ENV: "production" }, logger, lookup: lookupReturning("10.0.0.5", "8.8.8.8") }),
        SmtpDestinationPolicyError
    );
});

test("development/test default (no explicit private-network flag) -> Mailpit-style 127.0.0.1 works", async () => {
    const result = await resolveAndValidateSmtpDestination({ host: "127.0.0.1", port: 1025, env: { NODE_ENV: "test" }, logger });
    assert.equal(result.resolvedAddress, "127.0.0.1");
});

test("production + private networks disabled -> Mailpit/private destination fails even on the dev port", async () => {
    await assert.rejects(resolveAndValidateSmtpDestination({ host: "127.0.0.1", port: 1025, env: { NODE_ENV: "production", EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS: false, EMAIL_SMTP_ALLOWED_PORTS: "1025" }, logger }), SmtpDestinationPolicyError);
});

test("explicit infrastructure allowlist permits a private relay even in production", async () => {
    const result = await resolveAndValidateSmtpDestination({
        host: "relay.internal.example.com",
        port: 587,
        env: { NODE_ENV: "production", EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS: false, EMAIL_SMTP_PRIVATE_ALLOWLIST: "10.50.1.20,10.50.1.21" },
        logger,
        lookup: lookupReturning("10.50.1.20"),
    });
    assert.equal(result.resolvedAddress, "10.50.1.20");
});

test("the tenant-facing provider config schema has no field that can set/override the private-network policy -- only env-level knobs do", () => {
    const { createProviderConfigSchema, updateProviderConfigSchema } = require("../../src/validators/providerRequest");
    for (const schema of [createProviderConfigSchema, updateProviderConfigSchema]) {
        const result = schema.safeParse({ provider_code: "smtp", display_name: "x", config: { host: "10.0.0.1", port: 25 }, allow_private_network: true });
        assert.equal(result.success, false, "a body with allow_private_network must be rejected by the STRICT schema, proving no such field exists");
    }
});

test("an unresolvable hostname does not throw synchronously (async rejection only) and never returns a resolved address", async () => {
    const failingLookup = async () => {
        throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    };
    await assert.rejects(resolveAndValidateSmtpDestination({ host: "does-not-exist.invalid", port: 587, env: { NODE_ENV: "production" }, logger, lookup: failingLookup }), SmtpDestinationPolicyError);
});
