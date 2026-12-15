// SMTP host / private-network policy (Phase 13 hardening, review finding
// #7: "Notification Service token over-authority... SMTP host SSRF/network
// policy... If tenant admins can enter arbitrary SMTP hosts, you need a
// deliberate stance on private IPs/internal hosts").
//
// Product decision (Triostack SaaS): tenant-configured SMTP may connect
// only to PUBLIC network destinations in production. Private, loopback,
// link-local, multicast, unspecified, and cloud-metadata destinations are
// denied by default. Private SMTP is reachable ONLY through a
// platform-controlled allowlist (EMAIL_SMTP_PRIVATE_ALLOWLIST) -- never a
// tenant-controlled bypass. Tenant provider configuration has no field that
// can set/override this; the only knobs are process-level env vars an
// operator controls.
//
// Two enforcement points (see smtp.transportFactory.js / smtp.adapter.js):
//   1. Provider create/update -- best-effort, early rejection of obvious
//      cases (a literal prohibited IP, or a hostname that ALREADY resolves
//      to one). NOT authoritative: DNS can change after the config is saved.
//   2. Immediately before every real SMTP connection -- authoritative. The
//      hostname is resolved HERE, validated, and the resolved address is
//      what the connection actually uses (see resolveAndValidateSmtpDestination)
//      -- Nodemailer is never given the original hostname to independently
//      re-resolve, which is what would otherwise make this vulnerable to a
//      DNS-rebinding attack (validate address A, connect to address B).
const dns = require("dns").promises;
const net = require("net");

class SmtpDestinationPolicyError extends Error {
    constructor(message, { reason } = {}) {
        super(message);
        this.name = "SmtpDestinationPolicyError";
        this.reason = reason;
    }
}

// ---------------------------------------------------------------------------
// IPv4
// ---------------------------------------------------------------------------
const ipv4ToInt = (address) => {
    const parts = address.split(".").map(Number);
    if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
        throw new Error(`invalid IPv4 address: ${address}`);
    }
    return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
};

const ipv4InCidr = (address, cidr) => {
    const [network, prefixStr] = cidr.split("/");
    const prefixLen = prefixStr === undefined ? 32 : Number(prefixStr);
    const addrInt = ipv4ToInt(address);
    const netInt = ipv4ToInt(network);
    const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
    return (addrInt & mask) === (netInt & mask);
};

// RFC 1918 / RFC 6598 / RFC 5735 / RFC 3927 / RFC 6890 special-use ranges,
// plus the well-known cloud-metadata address (169.254.169.254 already falls
// inside 169.254.0.0/16, listed explicitly below only for documentation).
const PROHIBITED_IPV4_CIDRS = Object.freeze([
    "0.0.0.0/8", // "this network" / unspecified
    "10.0.0.0/8", // RFC 1918 private
    "100.64.0.0/10", // RFC 6598 carrier-grade NAT
    "127.0.0.0/8", // loopback
    "169.254.0.0/16", // link-local (includes 169.254.169.254 cloud metadata)
    "172.16.0.0/12", // RFC 1918 private
    "192.0.0.0/24", // IETF protocol assignments
    "192.168.0.0/16", // RFC 1918 private
    "198.18.0.0/15", // benchmarking
    "224.0.0.0/4", // multicast
    "240.0.0.0/4", // reserved
]);

const isProhibitedIpv4 = (address) => PROHIBITED_IPV4_CIDRS.some((cidr) => ipv4InCidr(address, cidr));

// ---------------------------------------------------------------------------
// IPv6
// ---------------------------------------------------------------------------
/** Expands ANY valid IPv6 literal (compressed "::", or with an embedded
 * IPv4-mapped/compatible dotted-quad tail) into 8 16-bit groups. */
const expandIpv6 = (address) => {
    let addr = address;
    const ipv4Tail = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(addr);
    if (ipv4Tail) {
        const octets = ipv4Tail[1].split(".").map(Number);
        if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
            throw new Error(`invalid IPv6 address: ${address}`);
        }
        const hi = ((octets[0] << 8) | octets[1]).toString(16);
        const lo = ((octets[2] << 8) | octets[3]).toString(16);
        addr = `${addr.slice(0, addr.length - ipv4Tail[1].length)}${hi}:${lo}`;
    }

    const doubleColonCount = (addr.match(/::/g) || []).length;
    if (doubleColonCount > 1) throw new Error(`invalid IPv6 address: ${address}`);

    let head;
    let tail;
    if (doubleColonCount === 1) {
        const sides = addr.split("::");
        head = sides[0] ? sides[0].split(":").filter((s) => s !== "") : [];
        tail = sides[1] ? sides[1].split(":").filter((s) => s !== "") : [];
    } else {
        head = addr.split(":").filter((s) => s !== "");
        tail = [];
    }

    const missing = 8 - head.length - tail.length;
    if (missing < 0) throw new Error(`invalid IPv6 address: ${address}`);
    const groups = [...head, ...Array(missing).fill("0"), ...tail];
    if (groups.length !== 8 || groups.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) {
        throw new Error(`invalid IPv6 address: ${address}`);
    }
    return groups.map((g) => parseInt(g, 16));
};

const ipv6ToBigInt = (address) => expandIpv6(address).reduce((acc, group) => (acc << 16n) | BigInt(group), 0n);

const ipv6InCidr = (address, cidr) => {
    const [network, prefixStr] = cidr.split("/");
    const prefixLen = prefixStr === undefined ? 128 : Number(prefixStr);
    const shift = BigInt(128 - prefixLen);
    const addrBig = ipv6ToBigInt(address);
    const netBig = ipv6ToBigInt(network);
    return shift === 0n ? addrBig === netBig : addrBig >> shift === netBig >> shift;
};

const PROHIBITED_IPV6_CIDRS = Object.freeze([
    "::/128", // unspecified
    "::1/128", // loopback
    "fc00::/7", // unique local (RFC 4193)
    "fe80::/10", // link-local
    "ff00::/8", // multicast
]);

/** IPv4-mapped IPv6 (::ffff:a.b.c.d) -> "a.b.c.d", else null. Checking only
 * the IPv6 CIDR list would miss this -- the embedded IPv4 must ALSO be
 * checked against the IPv4 policy (spec: a string-contains check on
 * "127.0.0.1" is not sufficient; this handles the general case numerically). */
const extractIpv4Mapped = (address) => {
    const groups = expandIpv6(address);
    const isMapped = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff;
    if (!isMapped) return null;
    const g6 = groups[6];
    const g7 = groups[7];
    return [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff].join(".");
};

const isProhibitedIpv6 = (address) => {
    const mapped = extractIpv4Mapped(address);
    if (mapped) return isProhibitedIpv4(mapped);
    return PROHIBITED_IPV6_CIDRS.some((cidr) => ipv6InCidr(address, cidr));
};

/** @returns {boolean} true if `address` (a literal IPv4/IPv6 string) is a prohibited destination. Non-IP input is treated as prohibited (fail closed). */
const isProhibitedIp = (address) => {
    const version = net.isIP(address);
    if (version === 4) return isProhibitedIpv4(address);
    if (version === 6) return isProhibitedIpv6(address);
    return true;
};

// ---------------------------------------------------------------------------
// Platform-controlled allowlist (EMAIL_SMTP_PRIVATE_ALLOWLIST) -- IPs or
// CIDRs, comma-separated. This is an operator/infrastructure knob only:
// nothing in the tenant-facing provider config schema can set or influence it.
// ---------------------------------------------------------------------------
const parseAllowlist = (raw) =>
    String(raw || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

const isAllowlisted = (address, allowlistEntries) => {
    if (!allowlistEntries.length) return false;
    const version = net.isIP(address);
    for (const entry of allowlistEntries) {
        try {
            if (entry.includes("/")) {
                if (version === 4 && ipv4InCidr(address, entry)) return true;
                if (version === 6 && ipv6InCidr(address, entry)) return true;
            } else if (entry === address) {
                // Bare IP entry: exact literal match only. Anything needing
                // normalization (e.g. a differently-formatted equivalent
                // IPv6 literal) should be expressed as a /128 or /32 CIDR instead.
                return true;
            }
        } catch {
            // A malformed allowlist entry never grants access; it is simply skipped.
        }
    }
    return false;
};

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------
// SaaS-recommended policy (not the flexible "any 1-65535" alternative):
// restrict to well-known SMTP ports plus Mailpit's dev default (1025) so a
// single static allowlist works unchanged across dev/test/production
// without weakening production meaningfully (probing capability is not
// materially different with or without 1025 present).
const DEFAULT_ALLOWED_PORTS = Object.freeze([25, 465, 587, 2525, 1025]);

const parsePortAllowlist = (raw) => {
    if (raw === undefined || raw === null || raw === "") return DEFAULT_ALLOWED_PORTS;
    return String(raw)
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0 && n <= 65535);
};

// ---------------------------------------------------------------------------
// Environment resolution -- deliberately tolerant of a missing/partial
// `env`: call sites that don't thread a real env through (bare unit-test
// helpers, ad-hoc scripts) get PERMISSIVE dev-like behavior, identical to
// this policy simply not existing -- never a surprise production-strength
// block from an incidental caller. Real runtime wiring (worker.role.js,
// providerConfig.service.js, services/index.js) always passes the real env.
// ---------------------------------------------------------------------------
const effectiveAllowPrivateNetworks = (env) => {
    // Product decision: production is stricter than the env var alone --
    // EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS has no effect in production. The
    // ONLY way to reach a private destination in production is the
    // platform-controlled EMAIL_SMTP_PRIVATE_ALLOWLIST. This makes
    // "tenant provider config bypasses the policy" structurally impossible:
    // there is no tenant-reachable field that maps to this flag at all.
    if (env && env.NODE_ENV === "production") return false;
    if (!env || env.EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS === undefined) return true;
    return Boolean(env.EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS);
};

const assertPortAllowed = (port, env) => {
    const allowedPorts = parsePortAllowlist(env ? env.EMAIL_SMTP_ALLOWED_PORTS : undefined);
    if (!allowedPorts.includes(port)) {
        throw new SmtpDestinationPolicyError("The configured SMTP destination is not permitted.", { reason: "port_not_allowed" });
    }
};

/**
 * Resolve `host` (or accept it as-is if already a literal IP) and validate
 * EVERY returned address against policy. Rejects the hostname entirely if
 * ANY resolved address is prohibited (never silently picks a "safe" one and
 * ignores the rest).
 *
 * @param {{ host: string, port: number, env?: object, logger?: object, context?: object, lookup?: Function }} params
 *   lookup  injectable for tests; defaults to dns.promises.lookup
 * @returns {Promise<{ resolvedAddress: string, hostname: string }>}
 * @throws {SmtpDestinationPolicyError}
 */
const resolveAndValidateSmtpDestination = async ({ host, port, env, logger, context = {}, lookup = dns.lookup }) => {
    assertPortAllowed(port, env);

    const allowPrivate = effectiveAllowPrivateNetworks(env);
    const allowlist = parseAllowlist(env ? env.EMAIL_SMTP_PRIVATE_ALLOWLIST : undefined);

    const literalVersion = net.isIP(host);
    let addresses;
    if (literalVersion !== 0) {
        addresses = [host];
    } else {
        try {
            const results = await lookup(host, { all: true, verbatim: true });
            addresses = results.map((r) => r.address);
        } catch (error) {
            throw new SmtpDestinationPolicyError("The configured SMTP destination is not permitted.", { reason: "dns_resolution_failed" });
        }
    }
    if (!addresses.length) {
        throw new SmtpDestinationPolicyError("The configured SMTP destination is not permitted.", { reason: "no_addresses_resolved" });
    }

    for (const address of addresses) {
        if (isAllowlisted(address, allowlist)) continue;
        if (isProhibitedIp(address)) {
            if (allowPrivate) continue;
            if (logger) {
                logger.warn("smtp_destination_policy.blocked", { ...context, host, resolvedAddress: address, reason: "prohibited_destination" });
            }
            throw new SmtpDestinationPolicyError("The configured SMTP destination is not permitted.", { reason: "prohibited_destination" });
        }
    }

    return { resolvedAddress: addresses[0], hostname: host };
};

module.exports = {
    SmtpDestinationPolicyError,
    resolveAndValidateSmtpDestination,
    isProhibitedIp,
    isProhibitedIpv4,
    isProhibitedIpv6,
    isAllowlisted,
    effectiveAllowPrivateNetworks,
    assertPortAllowed,
    parseAllowlist,
    parsePortAllowlist,
    DEFAULT_ALLOWED_PORTS,
    PROHIBITED_IPV4_CIDRS,
    PROHIBITED_IPV6_CIDRS,
};
