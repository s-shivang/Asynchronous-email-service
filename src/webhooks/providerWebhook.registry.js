// Maps provider_code -> a webhook adapter factory, mirroring
// providers/provider.registry.js's shape but entirely separate: not every
// send-capable provider has a webhook channel (SMTP never will, spec §3),
// and the reverse could in principle be true too. Nothing above this
// boundary (the public ingestion controller, webhookProcessor.service.js)
// contains a provider_code conditional of its own (spec §6).
const { isValidWebhookAdapter } = require("./providerWebhook.interface");
const { createTestWebhookAdapter } = require("./providers/test.webhookAdapter");
const { createResendWebhookAdapter } = require("./providers/resend.webhookAdapter");

/**
 * @param {{ env: { NODE_ENV: string } }} deps
 * @returns {{ resolve: (providerCode: string) => object|null, supports: (providerCode: string) => boolean }}
 */
const createProviderWebhookRegistry = ({ env }) => {
    const factories = new Map([
        // Dev/test only -- gated HERE, in code, not merely by the catalog
        // row's `active` flag (an admin flipping a DB flag must never be
        // enough to expose this in production). This is the actual
        // enforcement of spec §62's "must be dev/test only... do not expose
        // an unauthenticated production endpoint for synthetic events".
        ["test", () => (env.NODE_ENV === "production" ? null : createTestWebhookAdapter())],
        // Workstream 4: Resend's real, always-on webhook channel -- not
        // gated by NODE_ENV like "test" above, since this is a genuine
        // provider integration, not a synthetic dev/test fixture.
        ["resend", () => createResendWebhookAdapter()],
        // SMTP has no webhook adapter at all -- generic SMTP does not provide
        // a standardized delivery-event channel (spec §3). Not registered,
        // never will be under this provider_code.
    ]);

    const resolve = (providerCode) => {
        const factory = factories.get(providerCode);
        if (!factory) return null;
        const adapter = factory();
        if (!adapter) return null;
        if (!isValidWebhookAdapter(adapter)) {
            throw new Error(`webhook adapter "${providerCode}" does not satisfy the ProviderWebhook interface`);
        }
        return adapter;
    };

    const supports = (providerCode) => resolve(providerCode) !== null;

    return { resolve, supports };
};

module.exports = { createProviderWebhookRegistry };
