// email_dlq_entries. Creation only in Phase 3 -- redrive/resolve are Phase 6.
// Duplicate-entry protection comes from the SAME guard that prevents
// duplicate terminal processing: create() is only ever called immediately
// after email.repository's markFailedTerminalInScope succeeds (i.e. the
// email was still PROCESSING, exclusively claimed by this worker
// invocation), so a stale/duplicate job redelivery for an already
// FAILED_TERMINAL message never reaches this call at all.
const COLUMNS = `
    id, tenant_id, organization_id, email_id, source_queue, terminal_reason, error_class, error_code,
    error_message, attempt_count, status, redrive_count, last_redriven_at, redriven_by_user_id,
    resolved_at, resolved_by_user_id, resolution_note, actor_type, created_at, updated_at`;

const create = async (db, { tenantId, organizationId, emailId, sourceQueue, terminalReason, errorClass, errorCode, errorMessage, attemptCount, actorType }) => {
    const result = await db.query(
        `INSERT INTO email_dlq_entries
            (tenant_id, organization_id, email_id, source_queue, terminal_reason, error_class, error_code, error_message, attempt_count, actor_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING ${COLUMNS}`,
        [tenantId, organizationId, emailId, sourceQueue, terminalReason, errorClass ?? null, errorCode ?? null, errorMessage ?? null, attemptCount, actorType || "SYSTEM"]
    );
    return result.rows[0];
};

const findByEmailInScope = async (db, { emailId, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_dlq_entries WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 ORDER BY id`,
        [emailId, tenantId, organizationId]
    );
    return result.rows;
};

// ---------------------------------------------------------------------------
// Phase 6: DLQ list/detail/redrive.
// ---------------------------------------------------------------------------

const findByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_dlq_entries WHERE id = $1 AND tenant_id = $2 AND organization_id = $3`, [id, tenantId, organizationId]);
    return result.rows[0] || null;
};

/** Row lock for the redrive transaction (must run inside withTransaction). */
const lockByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_dlq_entries WHERE id = $1 AND tenant_id = $2 AND organization_id = $3 FOR UPDATE`, [id, tenantId, organizationId]);
    return result.rows[0] || null;
};

const buildListWhere = ({ tenantId, organizationId, filters = {} }) => {
    const clauses = ["tenant_id = $1", "organization_id = $2"];
    const params = [tenantId, organizationId];
    const push = (clause, value) => {
        params.push(value);
        clauses.push(clause.replace("$$", `$${params.length}`));
    };

    if (filters.status) push("status = $$", filters.status);
    if (filters.errorClass) push("error_class = $$", filters.errorClass);
    if (filters.errorCode) push("error_code = $$", filters.errorCode);
    if (filters.sourceQueue) push("source_queue = $$", filters.sourceQueue);
    if (filters.createdFrom) push("created_at >= $$", filters.createdFrom);
    if (filters.createdTo) push("created_at <= $$", filters.createdTo);

    return { where: clauses.join(" AND "), params };
};

const listInScope = async (db, { tenantId, organizationId, filters, limit, offset }) => {
    const { where, params } = buildListWhere({ tenantId, organizationId, filters });
    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_dlq_entries
         WHERE ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT $${limitParam} OFFSET $${offsetParam}`,
        [...params, limit, offset]
    );
    return result.rows;
};

const countInScope = async (db, { tenantId, organizationId, filters }) => {
    const { where, params } = buildListWhere({ tenantId, organizationId, filters });
    const result = await db.query(`SELECT count(*)::int AS n FROM email_dlq_entries WHERE ${where}`, params);
    return result.rows[0].n;
};

/**
 * Atomically flips OPEN -> REDRIVEN. The WHERE status = 'OPEN' predicate is
 * the concurrency guard (same pattern as email.repository's
 * claimForProcessingInScope): two concurrent redrive requests can both pass
 * the pre-checks (they were run under a row lock, so in practice only one
 * gets there first), but only the FIRST UPDATE here can ever match a row --
 * the second returns null and the caller reports a conflict, never a second
 * outbox row.
 */
const redriveInScope = async (db, { id, tenantId, organizationId, redrivenByUserId }) => {
    const result = await db.query(
        `UPDATE email_dlq_entries
         SET status = 'REDRIVEN', redrive_count = redrive_count + 1, last_redriven_at = now(), redriven_by_user_id = $4
         WHERE id = $1 AND tenant_id = $2 AND organization_id = $3 AND status = 'OPEN'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, redrivenByUserId ?? null]
    );
    return result.rows[0] || null;
};

/**
 * Marks a REDRIVEN entry RESOLVED once its email actually reaches ACCEPTED
 * (spec §24: "mark RESOLVED... on confirmed successful provider
 * acceptance", never merely because work was requeued). Called from
 * deliveryAttempt.service.js#success() inside the SAME transaction as the
 * ACCEPTED transition. A safe no-op when there is no REDRIVEN entry for this
 * email (the normal case -- most successful sends were never in the DLQ).
 */
const resolveRedrivenByEmailInScope = async (db, { emailId, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_dlq_entries
         SET status = 'RESOLVED', resolved_at = now()
         WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'REDRIVEN'
         RETURNING id`,
        [emailId, tenantId, organizationId]
    );
    return result.rowCount;
};

module.exports = {
    create,
    findByEmailInScope,
    findByIdInScope,
    lockByIdInScope,
    listInScope,
    countInScope,
    redriveInScope,
    resolveRedrivenByEmailInScope,
};
