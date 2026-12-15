// Append-only status history. Never updated or deleted by application code.
const COLUMNS = `id, email_id, tenant_id, organization_id, from_status, to_status, reason, actor_type, user_id, request_id, attempt_no, metadata, created_at`;

const append = async (db, { emailId, tenantId, organizationId, fromStatus, toStatus, reason, actorType, userId, requestId, attemptNo, metadata }) => {
    const result = await db.query(
        `INSERT INTO email_status_transitions
            (email_id, tenant_id, organization_id, from_status, to_status, reason, actor_type, user_id, request_id, attempt_no, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
         RETURNING ${COLUMNS}`,
        [emailId, tenantId, organizationId, fromStatus ?? null, toStatus, reason ?? null, actorType, userId ?? null, requestId ?? null, attemptNo ?? null, JSON.stringify(metadata || {})]
    );
    return result.rows[0];
};

const listByEmailInScope = async (db, { emailId, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_status_transitions
         WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3
         ORDER BY created_at, id`,
        [emailId, tenantId, organizationId]
    );
    return result.rows;
};

module.exports = { append, listByEmailInScope };
