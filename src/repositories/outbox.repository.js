// email_outbox. Phase 2 creates PENDING rows and flips PENDING -> CANCELLED.
// Phase 3's publisher claims with `status = 'PENDING' ... FOR UPDATE SKIP LOCKED`
// and marks PUBLISHED with a `WHERE status = 'PENDING'` predicate, so a
// cancellation that commits first can never be published afterwards.
const COLUMNS = `
    id, email_id, tenant_id, organization_id, queue_name, job_name, job_id, payload, status,
    available_at, published_at, cancelled_at, attempt_count, last_error, claimed_by, claimed_at, created_at, updated_at`;

const insertPending = async (db, { emailId, tenantId, organizationId, queueName, jobName, jobId, payload, availableAt }) => {
    const result = await db.query(
        `INSERT INTO email_outbox (email_id, tenant_id, organization_id, queue_name, job_name, job_id, payload, status, available_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'PENDING', COALESCE($8::timestamptz, now()))
         RETURNING ${COLUMNS}`,
        [emailId, tenantId, organizationId, queueName, jobName, jobId, JSON.stringify(payload || {}), availableAt || null]
    );
    return result.rows[0];
};

const listByEmailInScope = async (db, { emailId, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_outbox WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 ORDER BY id`,
        [emailId, tenantId, organizationId]
    );
    return result.rows;
};

/** PENDING -> CANCELLED for every unpublished row of the message. Returns the number of rows voided. */
const cancelPendingByEmailInScope = async (db, { emailId, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_outbox SET status = 'CANCELLED', cancelled_at = now()
         WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'PENDING'
         RETURNING id`,
        [emailId, tenantId, organizationId]
    );
    return result.rowCount;
};

// ---------------------------------------------------------------------------
// Phase 3: outbox publisher
// ---------------------------------------------------------------------------

/**
 * Atomically claim up to `limit` publishable rows: PENDING, due
 * (available_at <= now()), and not already claimed within the stale window
 * by another (possibly still-alive) publisher. A single UPDATE statement
 * wrapping a `SELECT ... FOR UPDATE SKIP LOCKED` subquery -- this is one
 * implicit transaction, so no explicit BEGIN/COMMIT is held open across the
 * later Redis call the caller makes with the claimed rows. Concurrent
 * publisher processes calling this at the same instant get disjoint rows
 * (SKIP LOCKED); a publisher that crashed after claiming leaves its rows
 * reclaimable once `claimed_at` falls outside `staleMs`.
 *
 * @returns {Promise<Array<{id, email_id, tenant_id, organization_id, queue_name, job_name, job_id, attempt_count}>>}
 */
const claimPending = async (db, { limit, claimedBy, staleMs }) => {
    const result = await db.query(
        `UPDATE email_outbox
         SET claimed_by = $2, claimed_at = now()
         WHERE id IN (
             SELECT id FROM email_outbox
             WHERE status = 'PENDING'
               AND available_at <= now()
               AND (claimed_at IS NULL OR claimed_at < now() - ($3 || ' milliseconds')::interval)
             ORDER BY available_at, id
             LIMIT $1
             FOR UPDATE SKIP LOCKED
         )
         RETURNING id, email_id, tenant_id, organization_id, queue_name, job_name, job_id, attempt_count`,
        [limit, claimedBy, String(staleMs)]
    );
    return result.rows;
};

/**
 * Mark a claimed row PUBLISHED after a successful BullMQ Queue.add(). The
 * `status = 'PENDING'` predicate is the cancellation-race guard: if the
 * message was cancelled after this row was claimed, this UPDATE matches
 * zero rows and the row stays CANCELLED (the BullMQ job that was already
 * added is a safe no-op -- the worker re-checks email_messages.status).
 * @returns {Promise<object|null>} the updated row, or null if it was no longer PENDING
 */
const markPublished = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_outbox
         SET status = 'PUBLISHED', published_at = now(), attempt_count = attempt_count + 1,
             claimed_by = NULL, claimed_at = NULL
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'PENDING'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

/**
 * Record a failed publish attempt (Queue.add() threw, or the mark-published
 * update itself failed after a successful add -- both are handled the same
 * way, safely, because the deterministic job id plus the worker's
 * PostgreSQL state guard make a redundant Queue.add() harmless). Releases
 * the claim and reschedules `available_at`; past `maxAttempts` the row
 * becomes PUBLISH_FAILED instead of PENDING -- an operator-visible, non-
 * terminal state (the message itself is untouched and stays QUEUED/
 * RETRY_WAIT in PostgreSQL; nothing is lost).
 * @returns {Promise<object|null>}
 */
const recordPublishFailure = async (db, { id, tenantId, organizationId, error, availableAt, maxAttempts }) => {
    const result = await db.query(
        `UPDATE email_outbox
         SET status = CASE WHEN attempt_count + 1 >= $4 THEN 'PUBLISH_FAILED' ELSE 'PENDING' END,
             attempt_count = attempt_count + 1,
             last_error = $5,
             available_at = $6::timestamptz,
             claimed_by = NULL, claimed_at = NULL
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'PENDING'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, maxAttempts, String(error || "").slice(0, 2000), availableAt]
    );
    return result.rows[0] || null;
};

// ---------------------------------------------------------------------------
// Phase 13: PUBLISH_FAILED recovery (spec review finding -- there was no
// operational path back from PUBLISH_FAILED at all; a row that exhausted
// EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS during a Redis outage stayed stuck
// forever even after Redis recovered, since claimPending() only ever
// selects `status = 'PENDING'`).
// ---------------------------------------------------------------------------

const findByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_outbox WHERE id = $1 AND tenant_id = $2 AND organization_id = $3`, [id, tenantId, organizationId]);
    return result.rows[0] || null;
};

const buildListWhere = ({ tenantId, organizationId, filters = {} }) => {
    const clauses = ["tenant_id = $1", "organization_id = $2"];
    const params = [tenantId, organizationId];
    if (filters.status) {
        params.push(filters.status);
        clauses.push(`status = $${params.length}`);
    }
    return { where: clauses.join(" AND "), params };
};

const listInScope = async (db, { tenantId, organizationId, filters, limit, offset }) => {
    const { where, params } = buildListWhere({ tenantId, organizationId, filters });
    const result = await db.query(`SELECT ${COLUMNS} FROM email_outbox WHERE ${where} ORDER BY id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
    return result.rows;
};

const countInScope = async (db, { tenantId, organizationId, filters }) => {
    const { where, params } = buildListWhere({ tenantId, organizationId, filters });
    const result = await db.query(`SELECT count(*)::int AS n FROM email_outbox WHERE ${where}`, params);
    return result.rows[0].n;
};

/**
 * PUBLISH_FAILED -> PENDING, available immediately. Resets attempt_count
 * back to 0 (a fresh set of EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS, not a
 * continuation -- this is an operator saying "conditions have changed, try
 * again cleanly", not "give it one more of the original attempts") and
 * clears last_error/claimed_by/claimed_at. Guarded on `status =
 * 'PUBLISH_FAILED'` so retrying a row that isn't actually stuck is a no-op
 * (returns null), never a race with a publisher that's concurrently
 * processing it.
 */
const retryPublishFailedInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_outbox
         SET status = 'PENDING', attempt_count = 0, last_error = NULL, available_at = now(),
             claimed_by = NULL, claimed_at = NULL
         WHERE id = $1 AND tenant_id = $2 AND organization_id = $3 AND status = 'PUBLISH_FAILED'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

module.exports = {
    insertPending,
    listByEmailInScope,
    cancelPendingByEmailInScope,
    claimPending,
    markPublished,
    recordPublishFailure,
    findByIdInScope,
    listInScope,
    countInScope,
    retryPublishFailedInScope,
};
