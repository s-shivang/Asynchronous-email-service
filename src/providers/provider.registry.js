// Maps a provider_code (from email_provider_configs / email_provider_catalog)
// to a factory that builds an adapter satisfying provider.interface.js.
// SMTP (Phase 4) and Resend (Workstream 4, the first real API provider) are
// registered; SES/SendGrid remain future work -- adding one means adding one
// map entry here (plus a config kit and, if it supports webhooks, a webhook
// adapter registration), never touching anything above this boundary.
const { isValidProvider } = require("./provider.interface");
const { createSmtpAdapter } = require("./smtp/smtp.adapter");
const { createResendAdapter } = require("./resend/resend.adapter");

/**
 * @param {{ transportCache?: object, env?: object, logger?: object }} [deps]
 *   env/logger  threaded through to the SMTP destination policy check
 *               (see smtpDestinationPolicy.js); omit only from bare/test callers.
 * @returns {{ resolve: (providerCode: string) => object|null, supports: (providerCode: string) => boolean }}
 */
const createProviderRegistry = ({ transportCache, env, logger } = {}) => {
    const factories = new Map([
        ["smtp", () => createSmtpAdapter({ transportCache, env, logger })],
        // Workstream 4: first real API provider. No transportCache -- that
        // concept is SMTP-specific (connection reuse); Resend is a single
        // stateless HTTPS call per send.
        ["resend", () => createResendAdapter({ env, logger })],
    ]);

    const resolve = (providerCode) => {
        const factory = factories.get(providerCode);
        if (!factory) return null;
        const provider = factory();
        if (!isValidProvider(provider)) {
            throw new Error(`provider "${providerCode}" does not satisfy the Provider interface`);
        }
        return provider;
    };

    const supports = (providerCode) => factories.has(providerCode);

    return { resolve, supports };
};

module.exports = { createProviderRegistry };
