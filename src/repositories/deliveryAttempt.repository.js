// email_delivery_attempts. attempt_no is supplied by the caller -- it comes
// from email_messages.attempt_count, reserved atomically by
// claimForProcessingInScope in the SAME transaction as insertStarted below,
// so numbering is race-free without relying on this table alone. The
// UNIQUE (email_id, attempt_no) constraint is the last line of defence.
const COLUMNS = `
    id, email_id, recipient_id, tenant_id, organization_id, attempt_no, provider, provider_config_id,
    result, error_class, error_code, error_message, retryable, started_at, completed_at, next_retry_at,
    provider_response_reference, worker_id, created_at, updated_at`;

const insertStarted = async (db, { emailId, tenantId, organizationId, attemptNo, workerId }) => {
    const result = await db.query(
        `INSERT INTO email_delivery_attempts (email_id, tenant_id, organization_id, attempt_no, started_at, worker_id)
         VALUES ($1, $2, $3, $4, now(), $5)
         RETURNING ${COLUMNS}`,
        [emailId, tenantId, organizationId, attemptNo, workerId ?? null]
    );
    return result.rows[0];
};

/**
 * Persist the outcome of a started attempt. `providerResponseReference` is
 * a short opaque reference only (never a full provider payload or secret --
 * see docs/architecture.md logging rules, which apply equally to storage).
 */
const complete = async (
    db,
    { id, tenantId, organizationId, result, errorClass, errorCode, errorMessage, retryable, nextRetryAt, providerResponseReference, provider, providerConfigId }
) => {
    const row = await db.query(
        `UPDATE email_delivery_attempts
         SET completed_at = now(), result = $4, error_class = $5, error_code = $6, error_message = $7,
             retryable = $8, next_retry_at = $9, provider_response_reference = $10,
             provider = COALESCE($11, provider), provider_config_id = COALESCE($12, provider_config_id)
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3
         RETURNING ${COLUMNS}`,
        [
            id,
            tenantId,
            organizationId,
            result,
            errorClass ?? null,
            errorCode ?? null,
            errorMessage ?? null,
            retryable ?? null,
            nextRetryAt ?? null,
            providerResponseReference ?? null,
            provider ?? null,
            providerConfigId ?? null,
        ]
    );
    return row.rows[0] || null;
};

const listByEmailInScope = async (db, { emailId, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_delivery_attempts
         WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3
         ORDER BY attempt_no`,
        [emailId, tenantId, organizationId]
    );
    return result.rows;
};

/** Latest attempt for an email that was started but never completed (reconciliation). */
const findLatestIncompleteByEmailInScope = async (db, { emailId, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_delivery_attempts
         WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND completed_at IS NULL
         ORDER BY attempt_no DESC
         LIMIT 1`,
        [emailId, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

module.exports = { insertStarted, complete, listByEmailInScope, findLatestIncompleteByEmailInScope };
