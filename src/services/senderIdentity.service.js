// Sender identity CRUD (Phase 4 spec §17). Every sender belongs to exactly
// one provider config in the SAME tenant/organization; verification_status
// is administrative only in Phase 4 -- there is no automated
// DNS/mailbox-ownership check, so a sender is never auto-marked VERIFIED
// just because it exists or because a provider connection test succeeded.
const { AppError } = require("../errors/AppError");
const { createRepositories } = require("../repositories");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const normalizeEmail = (value) => value.trim().toLowerCase();
const domainOf = (normalized) => normalized.slice(normalized.indexOf("@") + 1);

const present = (row) => ({
    id: row.id,
    tenant_id: row.tenant_id,
    organization_id: row.organization_id,
    provider_config_id: row.provider_config_id,
    display_name: row.display_name,
    email_address: row.email_address,
    domain: row.domain,
    verification_status: row.verification_status,
    active: row.active,
    is_default: row.is_default,
    verified_at: row.verified_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
});

/**
 * @param {{ logger: object, db: object, repositories?: object }} deps
 */
const createSenderIdentityService = ({ logger, db, repositories = createRepositories() }) => {
    const assertProviderInScope = async ({ providerConfigId, tenantId, organizationId }) => {
        const providerConfig = await repositories.providerConfigs.findByIdInScope(db, { id: providerConfigId, tenantId, organizationId });
        if (!providerConfig) throw AppError.validation("provider_config_id does not exist in this tenant/organization scope", [{ path: "provider_config_id", message: "not found" }]);
        return providerConfig;
    };

    const create = async ({ scope, body }) => {
        if (!EMAIL_RE.test(body.email_address)) {
            throw AppError.validation("Invalid email_address", [{ path: "email_address", message: "must be a valid email address" }]);
        }
        await assertProviderInScope({ providerConfigId: body.provider_config_id, tenantId: scope.tenantId, organizationId: scope.organizationId });

        const normalizedEmail = normalizeEmail(body.email_address);
        const row = await db.withTransaction(async (client) => {
            // Phase 13 fix: clear BEFORE insert -- see
            // providerConfig.service.js#create's identical comment (migration
            // 008's unique index is checked immediately, not deferred).
            if (body.is_default) {
                await repositories.senderIdentities.clearDefaultForProviderInScopeExcept(client, {
                    tenantId: scope.tenantId,
                    organizationId: scope.organizationId,
                    providerConfigId: body.provider_config_id,
                });
            }
            const inserted = await repositories.senderIdentities.insert(client, {
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                userId: scope.userId,
                actorType: scope.actorType,
                providerConfigId: body.provider_config_id,
                displayName: body.display_name,
                emailAddress: body.email_address.trim(),
                normalizedEmail,
                domain: domainOf(normalizedEmail),
                verificationStatus: "UNVERIFIED",
                active: body.active,
                isDefault: body.is_default,
            });
            return inserted;
        });

        logger.info("sender_identity.created", { senderIdentityId: row.id, tenantId: scope.tenantId, organizationId: scope.organizationId, providerConfigId: row.provider_config_id });
        return present(row);
    };

    const getById = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.senderIdentities.findByIdInScope(db, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Sender identity not found");
        return present(row);
    };

    const list = async ({ tenantId, organizationId }) => {
        const rows = await repositories.senderIdentities.listInScope(db, { tenantId, organizationId });
        return rows.map(present);
    };

    /**
     * verification_status may only be moved by an explicit administrative
     * action (this endpoint) -- never as a side effect of a successful send
     * or a successful provider connection test.
     */
    const update = async ({ id, scope, body }) => {
        const existing = await repositories.senderIdentities.findByIdInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        if (!existing) throw AppError.notFound("Sender identity not found");

        // verifiedAtProvided (not just "is verifiedAt truthy") is what lets
        // the repository tell "clear it to NULL" apart from "leave it
        // alone" -- see updateInScope's own comment for why COALESCE alone
        // silently failed to clear verified_at on VERIFIED -> FAILED.
        const verifiedAtProvided = body.verification_status !== undefined;
        const verifiedAt = body.verification_status === "VERIFIED" ? new Date() : null;

        const row = await db.withTransaction(async (client) => {
            // Phase 13 fix: clear BEFORE this row's own UPDATE sets
            // is_default=true -- see providerConfig.service.js#update's
            // identical comment. Uses `existing.provider_config_id` (already
            // fetched above) since `updated` doesn't exist yet at this point.
            if (body.is_default === true) {
                await repositories.senderIdentities.clearDefaultForProviderInScopeExcept(client, {
                    tenantId: scope.tenantId,
                    organizationId: scope.organizationId,
                    providerConfigId: existing.provider_config_id,
                    exceptId: id,
                });
            }
            const updated = await repositories.senderIdentities.updateInScope(client, {
                id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                displayName: body.display_name,
                verificationStatus: body.verification_status,
                active: body.active,
                isDefault: body.is_default,
                verifiedAt,
                verifiedAtProvided,
            });
            if (!updated) throw AppError.notFound("Sender identity not found");
            return updated;
        });

        logger.info("sender_identity.updated", { senderIdentityId: row.id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        return present(row);
    };

    const archive = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.senderIdentities.archiveInScope(db, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Sender identity not found");
        logger.info("sender_identity.archived", { senderIdentityId: id, tenantId, organizationId });
        return present(row);
    };

    return { create, getById, list, update, archive };
};

module.exports = { createSenderIdentityService, present };
