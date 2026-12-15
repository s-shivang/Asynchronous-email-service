// email_templates repository (single-version template CRUD).
// Scope model:
//   - TENANT:       tenant_id = $1, organization_id IS NULL (shared by all orgs in that tenant)
//   - ORGANIZATION: tenant_id = $1, organization_id = $2   (specific organization override)
const SCOPE_MATCH = "tenant_id = $1 AND (organization_id IS NULL OR organization_id = $2)";

const COLUMNS = `
    id, scope_type, tenant_id, organization_id, template_code, name, description, category, event_code,
    subject_template, html_template, text_template, variable_schema, sample_data,
    active, created_by_user_id, updated_by_user_id, actor_type, created_at, updated_at, archived_at`;

const insert = async (db, row) => {
    const result = await db.query(
        `INSERT INTO email_templates (
            scope_type, tenant_id, organization_id, template_code, name, description, category, event_code,
            subject_template, html_template, text_template, variable_schema, sample_data,
            active, created_by_user_id, updated_by_user_id, actor_type
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$15,$16)
        RETURNING ${COLUMNS}`,
        [
            row.scopeType,
            row.tenantId,
            row.organizationId,
            row.templateCode,
            row.name,
            row.description ?? null,
            row.category ?? null,
            row.eventCode ?? null,
            row.subjectTemplate,
            row.htmlTemplate ?? null,
            row.textTemplate ?? null,
            JSON.stringify(row.variableSchema ?? { type: "object", required: [], properties: {} }),
            row.sampleData === undefined || row.sampleData === null ? null : JSON.stringify(row.sampleData),
            row.active ?? true,
            row.userId ?? null,
            row.actorType,
        ]
    );
    return result.rows[0];
};

const findByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_templates WHERE id = $3 AND archived_at IS NULL AND (${SCOPE_MATCH})`,
        [tenantId, organizationId, id]
    );
    return result.rows[0] || null;
};

const findByIdInScopeAny = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_templates WHERE id = $3 AND (${SCOPE_MATCH})`,
        [tenantId, organizationId, id]
    );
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
    if (filters.active !== undefined) push("active = $$", filters.active);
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
 * Resolution hierarchy: ORGANIZATION override > TENANT shared template.
 */
const resolveByCode = async (db, { tenantId, organizationId, templateCode }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_templates
         WHERE template_code = $3 AND archived_at IS NULL AND active = true
           AND (
             (scope_type = 'ORGANIZATION' AND tenant_id = $1 AND organization_id = $2) OR
             (scope_type = 'TENANT' AND tenant_id = $1)
           )
         ORDER BY CASE scope_type WHEN 'ORGANIZATION' THEN 0 ELSE 1 END
         LIMIT 1`,
        [tenantId, organizationId, templateCode]
    );
    return result.rows[0] || null;
};

const updateInScope = async (db, { id, tenantId, organizationId, name, description, category, eventCode, subjectTemplate, htmlTemplate, textTemplate, variableSchema, sampleData, active, userId }) => {
    const result = await db.query(
        `UPDATE email_templates
         SET name = COALESCE($4, name),
             description = CASE WHEN $5::boolean THEN $6 ELSE description END,
             category = CASE WHEN $7::boolean THEN $8 ELSE category END,
             event_code = CASE WHEN $9::boolean THEN $10 ELSE event_code END,
             subject_template = COALESCE($11, subject_template),
             html_template = CASE WHEN $12::boolean THEN $13 ELSE html_template END,
             text_template = CASE WHEN $14::boolean THEN $15 ELSE text_template END,
             variable_schema = COALESCE($16::jsonb, variable_schema),
             sample_data = CASE WHEN $17::boolean THEN $18::jsonb ELSE sample_data END,
             active = COALESCE($19, active),
             updated_by_user_id = COALESCE($20, updated_by_user_id)
         WHERE id = $3 AND archived_at IS NULL AND (${SCOPE_MATCH})
         RETURNING ${COLUMNS}`,
        [
            tenantId,
            organizationId,
            id,
            name ?? null,
            description !== undefined,
            description ?? null,
            category !== undefined,
            category ?? null,
            eventCode !== undefined,
            eventCode ?? null,
            subjectTemplate ?? null,
            htmlTemplate !== undefined,
            htmlTemplate ?? null,
            textTemplate !== undefined,
            textTemplate ?? null,
            variableSchema === undefined ? null : JSON.stringify(variableSchema),
            sampleData !== undefined,
            sampleData === undefined || sampleData === null ? null : JSON.stringify(sampleData),
            active ?? null,
            userId ?? null,
        ]
    );
    return result.rows[0] || null;
};

const archiveInScope = async (db, { id, tenantId, organizationId, userId }) => {
    const result = await db.query(
        `UPDATE email_templates
         SET archived_at = now(), active = false, updated_by_user_id = $4
         WHERE id = $3 AND archived_at IS NULL AND (${SCOPE_MATCH})
         RETURNING ${COLUMNS}`,
        [tenantId, organizationId, id, userId ?? null]
    );
    return result.rows[0] || null;
};

const deleteByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `DELETE FROM email_templates WHERE id = $3 AND (${SCOPE_MATCH}) RETURNING id`,
        [tenantId, organizationId, id]
    );
    return result.rowCount > 0;
};

module.exports = {
    insert,
    findByIdInScope,
    findByIdInScopeAny,
    listInScope,
    countInScope,
    resolveByCode,
    updateInScope,
    archiveInScope,
    deleteByIdInScope,
};
