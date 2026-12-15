// email_layouts access. Same PLATFORM/TENANT/ORGANIZATION scope model and
// ownership predicate as email_templates -- see
// src/repositories/template.repository.js's header comment for the full
// rationale (trusted callers always carry a concrete tenant/org, so a
// TENANT-scoped row must match on tenant_id alone, any org within it).
const SCOPE_MATCH = "(tenant_id = $1 AND (organization_id IS NULL OR organization_id = $2)) OR scope_type = 'PLATFORM'";

const COLUMNS = `id, scope_type, tenant_id, organization_id, user_id, actor_type, layout_code, name, designer_schema, active, created_at, updated_at, archived_at`;

const insert = async (db, row) => {
    const result = await db.query(
        `INSERT INTO email_layouts (scope_type, tenant_id, organization_id, user_id, actor_type, layout_code, name, designer_schema)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
         RETURNING ${COLUMNS}`,
        [row.scopeType, row.tenantId, row.organizationId, row.userId ?? null, row.actorType, row.layoutCode, row.name, JSON.stringify(row.designerSchema)]
    );
    return result.rows[0];
};

const findByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_layouts WHERE id = $3 AND archived_at IS NULL AND (${SCOPE_MATCH})`, [tenantId, organizationId, id]);
    return result.rows[0] || null;
};

const listInScope = async (db, { tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_layouts WHERE archived_at IS NULL AND (${SCOPE_MATCH}) ORDER BY scope_type, name`, [tenantId, organizationId]);
    return result.rows;
};

const updateInScope = async (db, { id, tenantId, organizationId, name, designerSchema, active }) => {
    const result = await db.query(
        `UPDATE email_layouts
         SET name = COALESCE($4, name), designer_schema = COALESCE($5::jsonb, designer_schema), active = COALESCE($6, active)
         WHERE id = $3 AND archived_at IS NULL AND (${SCOPE_MATCH})
         RETURNING ${COLUMNS}`,
        [tenantId, organizationId, id, name ?? null, designerSchema === undefined ? null : JSON.stringify(designerSchema), active ?? null]
    );
    return result.rows[0] || null;
};

const archiveInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(`UPDATE email_layouts SET archived_at = now(), active = false WHERE id = $3 AND archived_at IS NULL AND (${SCOPE_MATCH}) RETURNING ${COLUMNS}`, [tenantId, organizationId, id]);
    return result.rows[0] || null;
};

module.exports = { insert, findByIdInScope, listInScope, updateInScope, archiveInScope };
