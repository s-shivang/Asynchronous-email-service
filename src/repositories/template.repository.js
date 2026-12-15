// email_templates access. Scope model (spec §5): PLATFORM (tenant_id NULL,
// organization_id NULL), TENANT (tenant_id set, organization_id NULL, shared
// by every organization in that tenant), ORGANIZATION (both set, exact org
// only). Every trusted internal caller ALWAYS carries a concrete
// tenantId/organizationId (trustedScope middleware requires both headers on
// every /internal/* request -- there is no "platform caller" identity in
// this phase), so the ownership predicate below is what actually decides
// reachability, for reads AND writes alike:
//
//   (tenant_id = caller.tenantId AND (organization_id IS NULL OR organization_id = caller.organizationId))
//     OR scope_type = 'PLATFORM'
//
// i.e. a caller can always reach: their own ORGANIZATION-scoped rows, any
// TENANT-scoped row for their own tenant (shared across every org in it,
// never another tenant's), and every PLATFORM-scoped row. PLATFORM write
// access is intentionally not further restricted in this phase -- there is
// no distinct platform-admin caller identity yet; see
// docs/phase-7-template-backend.md "Known risks" for the follow-up this
// implies (a BFF-side super-admin permission gate on scope_type=PLATFORM).
const SCOPE_MATCH = "(tenant_id = $1 AND (organization_id IS NULL OR organization_id = $2)) OR scope_type = 'PLATFORM'";

const COLUMNS = `
    id, scope_type, tenant_id, organization_id, template_code, name, description, category, event_code,
    status, active, current_draft_version_id, published_version_id,
    created_by_user_id, updated_by_user_id, actor_type, created_at, updated_at, archived_at`;

const insert = async (db, row) => {
    const result = await db.query(
        `INSERT INTO email_templates (
            scope_type, tenant_id, organization_id, template_code, name, description, category, event_code,
            created_by_user_id, updated_by_user_id, actor_type
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10)
        RETURNING ${COLUMNS}`,
        [row.scopeType, row.tenantId, row.organizationId, row.templateCode, row.name, row.description ?? null, row.category ?? null, row.eventCode ?? null, row.userId ?? null, row.actorType]
    );
    return result.rows[0];
};

/** A template belonging to the caller's own tenant (any org within it for a TENANT-scoped row, exact org for ORGANIZATION-scoped), or a PLATFORM-scoped row. */
const findByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_templates WHERE id = $3 AND archived_at IS NULL AND (${SCOPE_MATCH})`, [tenantId, organizationId, id]);
    return result.rows[0] || null;
};

/** Same as findByIdInScope but also returns archived rows (needed by getById/version history reads, spec §37). */
const findByIdInScopeAny = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_templates WHERE id = $3 AND (${SCOPE_MATCH})`, [tenantId, organizationId, id]);
    return result.rows[0] || null;
};

/** Row lock for publish/rollback/archive transactions. */
const lockByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_templates WHERE id = $3 AND archived_at IS NULL AND (${SCOPE_MATCH}) FOR UPDATE`, [tenantId, organizationId, id]);
    return result.rows[0] || null;
};

const buildListWhere = ({ tenantId, organizationId, filters = {} }) => {
    const clauses = [`(${SCOPE_MATCH})`];
    const params = [tenantId, organizationId];
    const push = (clause, value) => {
        params.push(value);
        clauses.push(clause.replace("$$", `$${params.length}`));
    };
    if (!filters.includeArchived) clauses.push("archived_at IS NULL");
    if (filters.status) push("status = $$", filters.status);
    if (filters.scopeType) push("scope_type = $$", filters.scopeType);
    if (filters.category) push("category = $$", filters.category);
    if (filters.eventCode) push("event_code = $$", filters.eventCode);
    if (filters.search) {
        params.push(`%${filters.search}%`);
        clauses.push(`(name ILIKE $${params.length} OR template_code ILIKE $${params.length})`);
    }
    return { where: clauses.join(" AND "), params };
};

const listInScope = async (db, { tenantId, organizationId, filters = {}, limit, offset }) => {
    const { where, params } = buildListWhere({ tenantId, organizationId, filters });
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_templates WHERE ${where} ORDER BY updated_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
    );
    return result.rows;
};

const countInScope = async (db, { tenantId, organizationId, filters = {} }) => {
    const { where, params } = buildListWhere({ tenantId, organizationId, filters });
    const result = await db.query(`SELECT count(*)::int AS n FROM email_templates WHERE ${where}`, params);
    return result.rows[0].n;
};

/**
 * Resolution hierarchy (spec §7/§44): ORGANIZATION override > TENANT
 * override > PLATFORM default, matched by template_code, only rows with a
 * published_version_id, never archived. One query, ordered by specificity.
 */
const resolveByCode = async (db, { tenantId, organizationId, templateCode }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_templates
         WHERE template_code = $3 AND archived_at IS NULL AND active = true AND published_version_id IS NOT NULL
           AND (
             (scope_type = 'ORGANIZATION' AND tenant_id = $1 AND organization_id = $2) OR
             (scope_type = 'TENANT' AND tenant_id = $1) OR
             (scope_type = 'PLATFORM')
           )
         ORDER BY CASE scope_type WHEN 'ORGANIZATION' THEN 0 WHEN 'TENANT' THEN 1 ELSE 2 END
         LIMIT 1`,
        [tenantId, organizationId, templateCode]
    );
    return result.rows[0] || null;
};

const updateInScope = async (db, { id, tenantId, organizationId, name, description, category, eventCode, active, userId }) => {
    const result = await db.query(
        `UPDATE email_templates
         SET name = COALESCE($4, name), description = COALESCE($5, description), category = COALESCE($6, category),
             event_code = COALESCE($7, event_code), active = COALESCE($8, active), updated_by_user_id = COALESCE($9, updated_by_user_id)
         WHERE id = $3 AND archived_at IS NULL AND (${SCOPE_MATCH})
         RETURNING ${COLUMNS}`,
        [tenantId, organizationId, id, name ?? null, description ?? null, category ?? null, eventCode ?? null, active ?? null, userId ?? null]
    );
    return result.rows[0] || null;
};

const setDraftVersionInScope = async (db, { id, tenantId, organizationId, draftVersionId }) => {
    const result = await db.query(`UPDATE email_templates SET current_draft_version_id = $4 WHERE id = $3 AND (${SCOPE_MATCH}) RETURNING ${COLUMNS}`, [tenantId, organizationId, id, draftVersionId]);
    return result.rows[0] || null;
};

/** Publish transition: draft consumed, published_version_id updated, status -> PUBLISHED. */
const applyPublishInScope = async (db, { id, tenantId, organizationId, publishedVersionId, userId }) => {
    const result = await db.query(
        `UPDATE email_templates
         SET published_version_id = $4, current_draft_version_id = NULL, status = 'PUBLISHED', updated_by_user_id = $5
         WHERE id = $3 AND (${SCOPE_MATCH})
         RETURNING ${COLUMNS}`,
        [tenantId, organizationId, id, publishedVersionId, userId ?? null]
    );
    return result.rows[0] || null;
};

const archiveInScope = async (db, { id, tenantId, organizationId, userId }) => {
    const result = await db.query(
        `UPDATE email_templates
         SET archived_at = now(), active = false, status = 'ARCHIVED', updated_by_user_id = $4
         WHERE id = $3 AND archived_at IS NULL AND (${SCOPE_MATCH})
         RETURNING ${COLUMNS}`,
        [tenantId, organizationId, id, userId ?? null]
    );
    return result.rows[0] || null;
};

module.exports = {
    insert,
    findByIdInScope,
    findByIdInScopeAny,
    lockByIdInScope,
    listInScope,
    countInScope,
    resolveByCode,
    updateInScope,
    setDraftVersionInScope,
    applyPublishInScope,
    archiveInScope,
};
