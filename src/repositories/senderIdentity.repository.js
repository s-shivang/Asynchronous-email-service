// email_sender_identities: tenant/org-scoped "From" identities. Every
// statement filters by id + tenant_id + organization_id, and every sender
// also carries the provider_config_id it belongs to -- a sender can never
// be selected for a provider it is not scoped to (Phase 4 spec §17/§28).
const COLUMNS = `
    id, scope_type, tenant_id, organization_id, user_id, actor_type, provider_config_id,
    display_name, email_address, normalized_email, domain,
    verification_status, active, is_default, verified_at,
    archived_at, created_at, updated_at`;

const insert = async (db, sender) => {
    // scope_type inferred from tenant_id's nullity -- same reasoning as
    // providerConfig.repository.js#insert.
    const scopeType = sender.tenantId == null ? "PLATFORM" : "TENANT_ORG";
    const result = await db.query(
        `INSERT INTO email_sender_identities (
            scope_type, tenant_id, organization_id, user_id, actor_type, provider_config_id,
            display_name, email_address, normalized_email, domain,
            verification_status, active, is_default
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        RETURNING ${COLUMNS}`,
        [
            scopeType,
            sender.tenantId,
            sender.organizationId,
            sender.userId ?? null,
            sender.actorType,
            sender.providerConfigId,
            sender.displayName,
            sender.emailAddress,
            sender.normalizedEmail,
            sender.domain,
            sender.verificationStatus ?? "UNVERIFIED",
            sender.active ?? true,
            sender.isDefault ?? false,
        ]
    );
    return result.rows[0];
};

const findByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_sender_identities
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND archived_at IS NULL`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

const listInScope = async (db, { tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_sender_identities
         WHERE tenant_id IS NOT DISTINCT FROM $1 AND organization_id IS NOT DISTINCT FROM $2 AND archived_at IS NULL
         ORDER BY created_at ASC`,
        [tenantId, organizationId]
    );
    return result.rows;
};

const findDefaultForProviderInScope = async (db, { tenantId, organizationId, providerConfigId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_sender_identities
         WHERE tenant_id IS NOT DISTINCT FROM $1 AND organization_id IS NOT DISTINCT FROM $2 AND provider_config_id = $3
           AND is_default = true AND active = true AND archived_at IS NULL
         LIMIT 1`,
        [tenantId, organizationId, providerConfigId]
    );
    return result.rows[0] || null;
};

/** Deterministic fallback when no default sender is set for the provider: oldest active sender. */
const findOldestActiveForProviderInScope = async (db, { tenantId, organizationId, providerConfigId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_sender_identities
         WHERE tenant_id IS NOT DISTINCT FROM $1 AND organization_id IS NOT DISTINCT FROM $2 AND provider_config_id = $3
           AND active = true AND archived_at IS NULL
         ORDER BY created_at ASC, id ASC
         LIMIT 1`,
        [tenantId, organizationId, providerConfigId]
    );
    return result.rows[0] || null;
};

// Phase 13 fix: verified_at cannot use the same COALESCE-on-null pattern as
// the other fields above, because NULL is itself a legitimate value to WRITE
// here (verification_status moving away from VERIFIED must CLEAR verified_at
// back to NULL) -- COALESCE can't distinguish "write NULL" from "omitted,
// leave unchanged", so it previously silently kept the stale verified_at
// timestamp forever once a sender was ever verified. `verifiedAtProvided`
// makes that distinction explicit: true whenever the service computed a
// verifiedAt value at all (including null, for the clear case), false only
// when verification_status was omitted entirely from the request body.
const updateInScope = async (db, { id, tenantId, organizationId, displayName, verificationStatus, active, isDefault, verifiedAt, verifiedAtProvided = false }) => {
    const result = await db.query(
        `UPDATE email_sender_identities
         SET display_name = COALESCE($4, display_name),
             verification_status = COALESCE($5, verification_status),
             active = COALESCE($6, active),
             is_default = COALESCE($7, is_default),
             verified_at = CASE WHEN $9 THEN $8 ELSE verified_at END
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND archived_at IS NULL
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, displayName ?? null, verificationStatus ?? null, active ?? null, isDefault ?? null, verifiedAt ?? null, verifiedAtProvided]
    );
    return result.rows[0] || null;
};

// Phase 13 fix: `exceptId` optional -- see providerConfig.repository.js's
// identical clearDefaultInScopeExcept comment for why (clear BEFORE
// insert/update, never after, once a real unique index enforces "at most
// one default" -- migration 008).
const clearDefaultForProviderInScopeExcept = async (db, { tenantId, organizationId, providerConfigId, exceptId }) => {
    if (exceptId === undefined || exceptId === null) {
        await db.query(
            `UPDATE email_sender_identities SET is_default = false
             WHERE tenant_id IS NOT DISTINCT FROM $1 AND organization_id IS NOT DISTINCT FROM $2 AND provider_config_id = $3 AND is_default = true`,
            [tenantId, organizationId, providerConfigId]
        );
        return;
    }
    await db.query(
        `UPDATE email_sender_identities SET is_default = false
         WHERE tenant_id IS NOT DISTINCT FROM $1 AND organization_id IS NOT DISTINCT FROM $2 AND provider_config_id = $3 AND id != $4 AND is_default = true`,
        [tenantId, organizationId, providerConfigId, exceptId]
    );
};

const archiveInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_sender_identities
         SET archived_at = now(), active = false, is_default = false
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND archived_at IS NULL
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

module.exports = {
    insert,
    findByIdInScope,
    listInScope,
    findDefaultForProviderInScope,
    findOldestActiveForProviderInScope,
    updateInScope,
    clearDefaultForProviderInScopeExcept,
    archiveInScope,
};
