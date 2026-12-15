// email_template_versions access. PUBLISHED content is immutable at the DB
// level (trg_template_version_immutable, migration 006) -- updateDraftInScope
// below is guarded additionally at the application layer with
// `version_status = 'DRAFT'` so a caller gets a clean "no rows" (-> 409) well
// before ever tripping that trigger.

const COLUMNS = `
    id, template_id, version_no, version_status, subject_template, preheader, designer_schema,
    compiled_html, compiled_text, variable_schema, sample_data, layout_id, checksum, source_version_id,
    created_by_user_id, actor_type, created_at, updated_at, published_at, published_by_user_id, archived_at`;

const insertDraft = async (db, row) => {
    const result = await db.query(
        `INSERT INTO email_template_versions (
            template_id, version_no, version_status, subject_template, preheader, designer_schema,
            variable_schema, sample_data, layout_id, source_version_id, created_by_user_id, actor_type
        ) VALUES ($1,$2,'DRAFT',$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8,$9,$10,$11)
        RETURNING ${COLUMNS}`,
        [
            row.templateId,
            row.versionNo,
            row.subjectTemplate ?? null,
            row.preheader ?? null,
            JSON.stringify(row.designerSchema ?? { version: 1, blocks: [] }),
            JSON.stringify(row.variableSchema ?? { type: "object", required: [], properties: {} }),
            row.sampleData === undefined ? null : row.sampleData === null ? null : JSON.stringify(row.sampleData),
            row.layoutId ?? null,
            row.sourceVersionId ?? null,
            row.userId ?? null,
            row.actorType,
        ]
    );
    return result.rows[0];
};

/** Next version number for a template, computed under the template row's own lock (caller must hold it -- see template.service.js). */
const nextVersionNo = async (db, { templateId }) => {
    const result = await db.query(`SELECT COALESCE(MAX(version_no), 0) + 1 AS next FROM email_template_versions WHERE template_id = $1`, [templateId]);
    return result.rows[0].next;
};

const findByIdInScope = async (db, { id, templateId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_template_versions WHERE id = $1 AND template_id = $2`, [id, templateId]);
    return result.rows[0] || null;
};

const listByTemplate = async (db, { templateId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_template_versions WHERE template_id = $1 ORDER BY version_no DESC`, [templateId]);
    return result.rows;
};

/** Loaded by id alone -- used at execution time from an already-locked template_version_id on email_messages (spec §42: never re-resolve template_code). */
const findById = async (db, { id }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_template_versions WHERE id = $1`, [id]);
    return result.rows[0] || null;
};

/** Partial update of a DRAFT version's editable content. Optimistic lock via ifUnmodifiedSince (spec §53), when supplied. */
const updateDraftInScope = async (db, { id, templateId, subjectTemplate, preheader, designerSchema, variableSchema, sampleData, layoutId, ifUnmodifiedSince }) => {
    const params = [id, templateId, subjectTemplate ?? null, preheader ?? null, designerSchema === undefined ? null : JSON.stringify(designerSchema), variableSchema === undefined ? null : JSON.stringify(variableSchema), sampleData === undefined ? null : sampleData === null ? "null" : JSON.stringify(sampleData), layoutId === undefined ? null : layoutId];
    let sql = `
        UPDATE email_template_versions
        SET subject_template = COALESCE($3, subject_template),
            preheader = COALESCE($4, preheader),
            designer_schema = COALESCE($5::jsonb, designer_schema),
            variable_schema = COALESCE($6::jsonb, variable_schema),
            sample_data = CASE WHEN $7::text IS NULL THEN sample_data ELSE $7::jsonb END,
            layout_id = CASE WHEN $8::bigint IS NULL AND $9 THEN NULL ELSE COALESCE($8::bigint, layout_id) END
        WHERE id = $1 AND template_id = $2 AND version_status = 'DRAFT'`;
    params.push(layoutId === null);
    if (ifUnmodifiedSince) {
        params.push(ifUnmodifiedSince);
        sql += ` AND updated_at = $${params.length}`;
    }
    sql += ` RETURNING ${COLUMNS}`;
    const result = await db.query(sql, params);
    return result.rows[0] || null;
};

/** Publish: content freeze + compiled output + status transition, all in one statement (guarded on version_status = 'DRAFT'). */
const publishInScope = async (db, { id, templateId, compiledHtml, compiledText, checksum, userId }) => {
    const result = await db.query(
        `UPDATE email_template_versions
         SET version_status = 'PUBLISHED', published_at = now(), published_by_user_id = $3,
             compiled_html = $4, compiled_text = $5, checksum = $6
         WHERE id = $1 AND template_id = $2 AND version_status = 'DRAFT'
         RETURNING ${COLUMNS}`,
        [id, templateId, userId ?? null, compiledHtml, compiledText, checksum]
    );
    return result.rows[0] || null;
};

const supersedeInScope = async (db, { id, templateId }) => {
    const result = await db.query(
        `UPDATE email_template_versions SET version_status = 'SUPERSEDED' WHERE id = $1 AND template_id = $2 AND version_status = 'PUBLISHED' RETURNING ${COLUMNS}`,
        [id, templateId]
    );
    return result.rows[0] || null;
};

module.exports = { insertDraft, nextVersionNo, findByIdInScope, findById, listByTemplate, updateDraftInScope, publishInScope, supersedeInScope };
