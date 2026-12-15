// Bounded, invalidation-aware Nodemailer transport cache (Phase 4 spec
// §13-14). Keyed by transportCacheKey() (provider_config_id + config
// version/hash, never a plaintext password). Reuses one transport per
// distinct key rather than opening a new SMTP connection per send/recipient;
// closes evicted/invalidated transports so sockets never leak.
const nodemailer = require("nodemailer");
const { transportCacheKey } = require("./smtp.config");
const { resolveAndValidateSmtpDestination } = require("../../security/smtpDestinationPolicy");

/**
 * Phase 13 (SMTP host SSRF policy): `resolvedHost`, when given, is the
 * ALREADY-validated numeric IP address the real TCP connection must use --
 * `config.host` is never handed to Nodemailer in that case, so Nodemailer
 * never performs its own, independent (and therefore DNS-rebinding-unsafe)
 * resolution. `tls.servername` always stays the ORIGINAL hostname so
 * certificate hostname verification still succeeds when connecting to a
 * bare IP (see smtpDestinationPolicy.js's module doc comment).
 */
const buildTransportOptions = (config, { resolvedHost } = {}) => ({
    host: resolvedHost || config.host,
    port: config.port,
    secure: Boolean(config.secure),
    requireTLS: Boolean(config.requireTLS),
    auth: config.username && config.password ? { user: config.username, pass: config.password } : undefined,
    connectionTimeout: config.connectionTimeoutMs,
    greetingTimeout: config.greetingTimeoutMs,
    socketTimeout: config.socketTimeoutMs,
    tls: {
        servername: (config.tls && config.tls.servername) || config.host,
        rejectUnauthorized: config.tls ? config.tls.rejectUnauthorized : true,
    },
    // One message at a time per transport; the cache itself provides reuse
    // across sends, so pooling here would just add another layer of state
    // to reason about for no correctness benefit at Phase 4's scale.
    pool: false,
});

/**
 * @param {{ maxSize?: number, createTransport?: typeof nodemailer.createTransport, env?: object, logger?: object }} [options]
 *   env/logger  threaded through to the SMTP destination policy check run
 *               before every NEW transport is created (see
 *               smtpDestinationPolicy.js) -- omitted only by bare/test
 *               callers, which then get permissive (dev-like) behavior.
 */
const createTransportCache = ({ maxSize = 50, createTransport = nodemailer.createTransport, env, logger } = {}) => {
    /** @type {Map<string, { transport: import("nodemailer").Transporter, key: string }>} */
    const entries = new Map();

    const closeEntry = (entry) => {
        try {
            entry.transport.close();
        } catch {
            // A transport that is already closed/broken is not an error worth
            // surfacing -- the cache is discarding it either way.
        }
    };

    const evictOldest = () => {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) return;
        closeEntry(entries.get(oldestKey));
        entries.delete(oldestKey);
    };

    /**
     * @param {{ providerConfigId: string, config: object, secretFingerprint: string }} params
     * @returns {Promise<import("nodemailer").Transporter>}
     * @throws {import("../../security/smtpDestinationPolicy").SmtpDestinationPolicyError}
     *   when `config.host`/`config.port` fails the SMTP destination policy --
     *   thrown BEFORE any transport is created or cached.
     */
    const getOrCreate = async ({ providerConfigId, config, secretFingerprint }) => {
        const key = transportCacheKey({ providerConfigId, config, secretFingerprint });
        const existing = entries.get(key);
        if (existing) {
            // Refresh LRU order. The destination was already validated when
            // this transport was first created; it is not re-validated on
            // every reuse (see smtpDestinationPolicy.js's module doc comment
            // on the freshness/rebinding tradeoff of a cached transport).
            entries.delete(key);
            entries.set(key, existing);
            return existing.transport;
        }

        const { resolvedAddress } = await resolveAndValidateSmtpDestination({ host: config.host, port: config.port, env, logger, context: { providerConfigId } });

        if (entries.size >= maxSize) evictOldest();

        const transport = createTransport(buildTransportOptions(config, { resolvedHost: resolvedAddress }));
        entries.set(key, { transport, key });
        return transport;
    };

    /** Invalidate every cached transport for one provider config (e.g. after a credential update). */
    const invalidate = (providerConfigId) => {
        for (const [key, entry] of entries) {
            if (key.startsWith(`${providerConfigId}:`)) {
                closeEntry(entry);
                entries.delete(key);
            }
        }
    };

    const closeAll = () => {
        for (const entry of entries.values()) closeEntry(entry);
        entries.clear();
    };

    const size = () => entries.size;

    return { getOrCreate, invalidate, closeAll, size };
};

module.exports = { createTransportCache, buildTransportOptions };
