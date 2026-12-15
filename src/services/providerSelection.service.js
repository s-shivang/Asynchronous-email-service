// Deterministic provider + sender resolution (Phase 4 spec §18-20/§28).
// Never random, never cross-tenant, never falls back to a different
// tenant's credentials. Resolution happens at EXECUTION time against the
// email's own tenant_id/organization_id -- a Phase 2 email may carry a
// provider_config_id/sender_identity_id that was never validated because
// these tables did not exist yet; an invalid/wrong-scope id here is a
// PERMANENT configuration failure, not silently ignored.
const { createRepositories } = require("../repositories");

class ProviderSelectionError extends Error {
    constructor(message, { type = "INVALID_PROVIDER_CONFIG" } = {}) {
        super(message);
        this.name = "ProviderSelectionError";
        this.type = type;
    }
}

/**
 * @param {{ db: object, repositories?: object }} deps
 */
const createProviderSelectionService = ({ db, repositories = createRepositories() }) => {
    /**
     * Provider selection order:
     *   1. email.provider_config_id, if it resolves to an ACTIVE, non-archived
     *      config in the SAME tenant/organization
     *   2. the tenant/org's active default config (is_default = true)
     *   3. the tenant/org's active config with the lowest `priority` value
     *   4. none of the above -> ProviderSelectionError (PERMANENT)
     */
    const resolveProviderConfig = async ({ email, tenantId, organizationId }) => {
        if (email.provider_config_id) {
            const explicit = await repositories.providerConfigs.findByIdInScope(db, { id: email.provider_config_id, tenantId, organizationId });
            if (!explicit) {
                throw new ProviderSelectionError(`provider_config_id ${email.provider_config_id} does not exist in this tenant/organization scope`);
            }
            if (!explicit.active) {
                throw new ProviderSelectionError(`provider_config_id ${email.provider_config_id} is not active`);
            }
            return explicit;
        }

        const byDefault = await repositories.providerConfigs.findDefaultInScope(db, { tenantId, organizationId });
        if (byDefault) return byDefault;

        const byPriority = await repositories.providerConfigs.listActiveByPriorityInScope(db, { tenantId, organizationId });
        if (byPriority.length) return byPriority[0];

        throw new ProviderSelectionError(`no active provider is configured for tenant ${tenantId} organization ${organizationId}`);
    };

    /**
     * Sender selection order (must belong to the SAME tenant/organization
     * AND the resolved provider config -- spec §20/§28, no spoofed From):
     *   1. email.sender_identity_id, if it resolves to an ACTIVE sender in
     *      scope AND belonging to the resolved provider config
     *   2. the resolved provider's default active sender
     *   3. the resolved provider's oldest active sender (deterministic fallback)
     *   4. none of the above -> ProviderSelectionError (PERMANENT)
     */
    const resolveSenderIdentity = async ({ email, tenantId, organizationId, providerConfig }) => {
        if (email.sender_identity_id) {
            const explicit = await repositories.senderIdentities.findByIdInScope(db, { id: email.sender_identity_id, tenantId, organizationId });
            if (!explicit) {
                throw new ProviderSelectionError(`sender_identity_id ${email.sender_identity_id} does not exist in this tenant/organization scope`);
            }
            if (explicit.provider_config_id !== providerConfig.id) {
                throw new ProviderSelectionError(`sender_identity_id ${email.sender_identity_id} does not belong to the resolved provider config`, { type: "SENDER_NOT_ALLOWED" });
            }
            if (!explicit.active) {
                throw new ProviderSelectionError(`sender_identity_id ${email.sender_identity_id} is not active`);
            }
            return explicit;
        }

        const byDefault = await repositories.senderIdentities.findDefaultForProviderInScope(db, { tenantId, organizationId, providerConfigId: providerConfig.id });
        if (byDefault) return byDefault;

        const oldest = await repositories.senderIdentities.findOldestActiveForProviderInScope(db, { tenantId, organizationId, providerConfigId: providerConfig.id });
        if (oldest) return oldest;

        throw new ProviderSelectionError(`no active sender identity is configured for provider ${providerConfig.id} in tenant ${tenantId} organization ${organizationId}`);
    };

    /**
     * @returns {Promise<{ providerConfig: object, senderIdentity: object }>}
     */
    const resolve = async ({ email, tenantId, organizationId }) => {
        const providerConfig = await resolveProviderConfig({ email, tenantId, organizationId });
        const senderIdentity = await resolveSenderIdentity({ email, tenantId, organizationId, providerConfig });
        return { providerConfig, senderIdentity };
    };

    return { resolve, resolveProviderConfig, resolveSenderIdentity };
};

module.exports = { createProviderSelectionService, ProviderSelectionError };
