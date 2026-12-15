// email_provider_configs: tenant/org-scoped provider credentials. Every
// statement filters by id + tenant_id + organization_id (never id alone) --
// see docs/architecture.md scoping rule, restated in Phase 4 spec §11.
//
// encrypted_config is selected ONLY by the *WithSecret variants, used
// exclusively at execution time (decrypt to build a transport) and by the
// test-connection flow. Every other read uses the public column set so a
// plaintext-adjacent value never travels through a code path that doesn't
// need it.
const PUBLIC_COLUMNS = `
    id, scope_type, tenant_id, organization_id, user_id, actor_type,
    provider_catalog_id, provider_code, display_name,
    encryption_version, encryption_key_id, secret_fingerprint, priority, active, is_default,
    max_concurrency, max_per_minute,
    last_tested_at, last_test_status, last_test_error_code,
    archived_at, created_at, updated_at`;

const WITH_SECRET_COLUMNS = `${PUBLIC_COLUMNS}, encrypted_config`;
const WITH_WEBHOOK_SECRET_COLUMNS = `${PUBLIC_COLUMNS}, webhook_secret_encrypted, webhook_secret_key_id`;

const insert = async (db, config) => {
    // scope_type is INFERRED from tenant_id's nullity, never trusted as a
    // separate caller-supplied field that could drift from the actual
    // tenantId/organizationId values passed -- a null tenantId always means
    // PLATFORM, a non-null one always means TENANT_ORG, matching
    // ck_email_provider_configs_scope exactly (migration 012).
    const scopeType = config.tenantId == null ? "PLATFORM" : "TENANT_ORG";
    const result = await db.query(
        `INSERT INTO email_provider_configs (
            scope_type, tenant_id, organization_id, user_id, actor_type,
            provider_catalog_id, provider_code, display_name,
            encrypted_config, encryption_version, encryption_key_id, secret_fingerprint,
            priority, active, is_default, max_concurrency, max_per_minute
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
        RETURNING ${PUBLIC_COLUMNS}`,
        [
            scopeType,
            config.tenantId,
            config.organizationId,
            config.userId ?? null,
            config.actorType,
            config.providerCatalogId,
            config.providerCode,
            config.displayName,
            config.encryptedConfig,
            config.encryptionVersion ?? 1,
            config.encryptionKeyId,
            config.secretFingerprint,
            config.priority ?? 100,
            config.active ?? true,
            config.isDefault ?? false,
            config.maxConcurrency ?? null,
            config.maxPerMinute ?? null,
        ]
    );
    return result.rows[0];
};

const findByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${PUBLIC_COLUMNS} FROM email_provider_configs
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND archived_at IS NULL`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

const findByIdInScopeWithSecret = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${WITH_SECRET_COLUMNS} FROM email_provider_configs
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND archived_at IS NULL`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

const listInScope = async (db, { tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${PUBLIC_COLUMNS} FROM email_provider_configs
         WHERE tenant_id IS NOT DISTINCT FROM $1 AND organization_id IS NOT DISTINCT FROM $2 AND archived_at IS NULL
         ORDER BY priority ASC, created_at ASC`,
        [tenantId, organizationId]
    );
    return result.rows;
};

const findDefaultInScope = async (db, { tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${PUBLIC_COLUMNS} FROM email_provider_configs
         WHERE tenant_id IS NOT DISTINCT FROM $1 AND organization_id IS NOT DISTINCT FROM $2
           AND is_default = true AND active = true AND archived_at IS NULL
         LIMIT 1`,
        [tenantId, organizationId]
    );
    return result.rows[0] || null;
};

/** Priority-ordered active configs, used as the deterministic fallback when no default is set. */
const listActiveByPriorityInScope = async (db, { tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${PUBLIC_COLUMNS} FROM email_provider_configs
         WHERE tenant_id IS NOT DISTINCT FROM $1 AND organization_id IS NOT DISTINCT FROM $2 AND active = true AND archived_at IS NULL
         ORDER BY priority ASC, id ASC`,
        [tenantId, organizationId]
    );
    return result.rows;
};

/**
 * Partial update. Every field is optional; omitted fields keep their
 * current value (COALESCE). Passing `isDefault: true` does NOT clear other
 * rows' is_default -- the service layer owns that invariant inside one
 * transaction (see providerConfig.service.js).
 */
const updateInScope = async (db, { id, tenantId, organizationId, displayName, encryptedConfig, encryptionVersion, encryptionKeyId, secretFingerprint, priority, active, isDefault, maxConcurrency, maxPerMinute }) => {
    const result = await db.query(
        `UPDATE email_provider_configs
         SET display_name = COALESCE($4, display_name),
             encrypted_config = COALESCE($5, encrypted_config),
             encryption_version = COALESCE($6, encryption_version),
             encryption_key_id = COALESCE($7, encryption_key_id),
             secret_fingerprint = COALESCE($8, secret_fingerprint),
             priority = COALESCE($9, priority),
             active = COALESCE($10, active),
             is_default = COALESCE($11, is_default),
             max_concurrency = COALESCE($12, max_concurrency),
             max_per_minute = COALESCE($13, max_per_minute)
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND archived_at IS NULL
         RETURNING ${PUBLIC_COLUMNS}`,
        [id, tenantId, organizationId, displayName ?? null, encryptedConfig ?? null, encryptionVersion ?? null, encryptionKeyId ?? null, secretFingerprint ?? null, priority ?? null, active ?? null, isDefault ?? null, maxConcurrency ?? null, maxPerMinute ?? null]
    );
    return result.rows[0] || null;
};

/** Clears is_default on every OTHER active config in scope (used when a new default is set). */
// Phase 13 fix: `exceptId` is now optional so this can clear every current
// default in scope BEFORE a new row is inserted (there is no id to except
// yet at that point) -- see providerConfig.service.js#create. Previously
// this was always called AFTER the insert/update that set the new default,
// which worked at the application level but raced against the new
// migration-008 unique index: the INSERT/UPDATE setting is_default=true
// would itself violate uniqueness before this clearing step ever ran, since
// Postgres checks a unique index immediately, not deferred until COMMIT.
// Clearing first, inside the same transaction, avoids ever having two
// is_default=true rows exist simultaneously, even momentarily.
const clearDefaultInScopeExcept = async (db, { tenantId, organizationId, exceptId }) => {
    if (exceptId === undefined || exceptId === null) {
        await db.query(`UPDATE email_provider_configs SET is_default = false WHERE tenant_id IS NOT DISTINCT FROM $1 AND organization_id IS NOT DISTINCT FROM $2 AND is_default = true`, [tenantId, organizationId]);
        return;
    }
    await db.query(`UPDATE email_provider_configs SET is_default = false WHERE tenant_id IS NOT DISTINCT FROM $1 AND organization_id IS NOT DISTINCT FROM $2 AND id != $3 AND is_default = true`, [tenantId, organizationId, exceptId]);
};

const recordTestResultInScope = async (db, { id, tenantId, organizationId, status, errorCode }) => {
    const result = await db.query(
        `UPDATE email_provider_configs
         SET last_tested_at = now(), last_test_status = $4, last_test_error_code = $5
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND archived_at IS NULL
         RETURNING ${PUBLIC_COLUMNS}`,
        [id, tenantId, organizationId, status, errorCode ?? null]
    );
    return result.rows[0] || null;
};

const archiveInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_provider_configs
         SET archived_at = now(), active = false, is_default = false
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND archived_at IS NULL
         RETURNING ${PUBLIC_COLUMNS}`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

// ---------------------------------------------------------------------------
// Phase 10: webhook secret storage (spec §54, encrypted with the SAME
// credentialEncryption.js envelope as encrypted_config) and the ONE
// intentional exception to "every statement filters by tenant_id +
// organization_id" in this file. A public provider-webhook request names a
// specific provider_config_id in its URL and carries no trusted tenant/org
// header at all -- the row's own id IS the trust anchor (analogous to an
// idempotency-key or bearer-token lookup), and tenant_id/organization_id are
// then READ FROM this row, never accepted from anywhere else (spec §53).
// This method must never be used for anything reachable from a
// tenant-authenticated caller -- see webhookIngestion.controller.js for the
// only call site.
const findByIdForWebhookUnscoped = async (db, { id }) => {
    const result = await db.query(`SELECT ${WITH_WEBHOOK_SECRET_COLUMNS} FROM email_provider_configs WHERE id = $1 AND archived_at IS NULL`, [id]);
    return result.rows[0] || null;
};

const setWebhookSecretInScope = async (db, { id, tenantId, organizationId, webhookSecretEncrypted, webhookSecretFingerprint, webhookSecretKeyId }) => {
    const result = await db.query(
        `UPDATE email_provider_configs
         SET webhook_secret_encrypted = $4, webhook_secret_fingerprint = $5, webhook_secret_key_id = $6
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND archived_at IS NULL
         RETURNING ${PUBLIC_COLUMNS}`,
        [id, tenantId, organizationId, webhookSecretEncrypted, webhookSecretFingerprint, webhookSecretKeyId]
    );
    return result.rows[0] || null;
};

// ---------------------------------------------------------------------------
// Workstream 3 (encryption-key rotation): support for
// src/security/rotateEncryptionKeys.js. Deliberately UNSCOPED by
// tenant/organization (a rotation job is a platform-operator action across
// every tenant, analogous to findByIdForWebhookUnscoped's own justification
// above) but never exposed through any tenant-facing route.

/**
 * One page of rows whose credential is still on `keyId`, oldest id first --
 * a stable order so repeated bounded-batch calls make steady forward
 * progress without re-visiting already-rotated rows.
 */
const listByEncryptionKeyId = async (db, { keyId, limit, afterId = 0 }) => {
    const result = await db.query(
        `SELECT id, tenant_id, organization_id, encrypted_config, encryption_key_id
         FROM email_provider_configs
         WHERE encryption_key_id = $1 AND id > $2 AND archived_at IS NULL
         ORDER BY id ASC
         LIMIT $3`,
        [keyId, afterId, limit]
    );
    return result.rows;
};

/** Same shape, for the webhook secret column -- NULL key ids (no webhook secret issued) never match a real keyId so they are naturally excluded. */
const listByWebhookSecretKeyId = async (db, { keyId, limit, afterId = 0 }) => {
    const result = await db.query(
        `SELECT id, tenant_id, organization_id, webhook_secret_encrypted, webhook_secret_key_id
         FROM email_provider_configs
         WHERE webhook_secret_key_id = $1 AND id > $2 AND archived_at IS NULL
         ORDER BY id ASC
         LIMIT $3`,
        [keyId, afterId, limit]
    );
    return result.rows;
};

/**
 * Re-encrypts one row's credential, guarded by an optimistic-concurrency
 * WHERE clause on the row's CURRENT key id: if the row was already rotated
 * (or otherwise changed) by another pass between the SELECT and this
 * UPDATE, `expectedCurrentKeyId` no longer matches, zero rows are affected,
 * and the caller treats that as "already handled" rather than an error --
 * this is what makes the rotation script resumable/idempotent/safe to
 * interrupt without any extra locking.
 */
const rotateEncryptionKeyInScope = async (db, { id, expectedCurrentKeyId, newEncryptedConfig, newKeyId, newSecretFingerprint }) => {
    const result = await db.query(
        `UPDATE email_provider_configs
         SET encrypted_config = $3, encryption_key_id = $4, secret_fingerprint = $5
         WHERE id = $1 AND encryption_key_id = $2
         RETURNING id`,
        [id, expectedCurrentKeyId, newEncryptedConfig, newKeyId, newSecretFingerprint]
    );
    return result.rowCount > 0;
};

/** Same optimistic-concurrency guard, for the webhook secret column. */
const rotateWebhookSecretKeyInScope = async (db, { id, expectedCurrentKeyId, newWebhookSecretEncrypted, newKeyId, newWebhookSecretFingerprint }) => {
    const result = await db.query(
        `UPDATE email_provider_configs
         SET webhook_secret_encrypted = $3, webhook_secret_key_id = $4, webhook_secret_fingerprint = $5
         WHERE id = $1 AND webhook_secret_key_id = $2
         RETURNING id`,
        [id, expectedCurrentKeyId, newWebhookSecretEncrypted, newKeyId, newWebhookSecretFingerprint]
    );
    return result.rowCount > 0;
};

/** Distinct key ids + row counts currently in use, for each encrypted column -- the "verify zero records use old key" check in the rotation lifecycle. */
const countByEncryptionKeyId = async (db) => {
    const result = await db.query(`SELECT encryption_key_id AS key_id, count(*)::int AS count FROM email_provider_configs WHERE archived_at IS NULL GROUP BY encryption_key_id ORDER BY encryption_key_id`);
    return result.rows;
};

const countByWebhookSecretKeyId = async (db) => {
    const result = await db.query(`SELECT webhook_secret_key_id AS key_id, count(*)::int AS count FROM email_provider_configs WHERE archived_at IS NULL AND webhook_secret_key_id IS NOT NULL GROUP BY webhook_secret_key_id ORDER BY webhook_secret_key_id`);
    return result.rows;
};

module.exports = {
    insert,
    findByIdInScope,
    findByIdInScopeWithSecret,
    findByIdForWebhookUnscoped,
    setWebhookSecretInScope,
    listInScope,
    findDefaultInScope,
    listActiveByPriorityInScope,
    updateInScope,
    clearDefaultInScopeExcept,
    recordTestResultInScope,
    archiveInScope,
    listByEncryptionKeyId,
    listByWebhookSecretKeyId,
    rotateEncryptionKeyInScope,
    rotateWebhookSecretKeyInScope,
    countByEncryptionKeyId,
    countByWebhookSecretKeyId,
};
