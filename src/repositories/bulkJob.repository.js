// email_bulk_jobs (Workstream 5). Every statement filters by tenant_id +
// organization_id, same discipline as every other tenant-owned table in
// this service.
const COLUMNS = `
    id, tenant_id, organization_id, user_id, actor_type, caller,
    display_name, template_code, template_id,
    status, chunk_size, total_count, queued_count, accepted_count, suppressed_count, failed_count, cancelled_count,
    error_message, finalized_at, started_at, completed_at, cancelled_at, created_at, updated_at`;

const insert = async (db, job) => {
    const result = await db.query(
        `INSERT INTO email_bulk_jobs (
            tenant_id, organization_id, user_id, actor_type, caller,
            display_name, template_code, template_id,
            status, chunk_size
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        RETURNING ${COLUMNS}`,
        [
            job.tenantId,
            job.organizationId,
            job.userId ?? null,
            job.actorType,
            job.caller,
            job.displayName,
            job.templateCode,
            job.templateId ?? null,
            job.status ?? "DRAFT",
            job.chunkSize,
        ]
    );
    return result.rows[0];
};

const findByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_bulk_jobs WHERE id = $1 AND tenant_id = $2 AND organization_id = $3`, [id, tenantId, organizationId]);
    return result.rows[0] || null;
};

/** Unscoped lookup for the chunk dispatcher/worker, which operate across every tenant (mirrors providerConfig.repository.js#findByIdForWebhookUnscoped's own justification). */
const findByIdUnscoped = async (db, { id }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_bulk_jobs WHERE id = $1`, [id]);
    return result.rows[0] || null;
};

const listInScope = async (db, { tenantId, organizationId, limit = 50, offset = 0 }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_bulk_jobs WHERE tenant_id = $1 AND organization_id = $2 ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
        [tenantId, organizationId, limit, offset]
    );
    return result.rows;
};

const countInScope = async (db, { tenantId, organizationId }) => {
    const result = await db.query(`SELECT count(*)::int AS count FROM email_bulk_jobs WHERE tenant_id = $1 AND organization_id = $2`, [tenantId, organizationId]);
    return result.rows[0].count;
};

/** Adds `count` freshly-uploaded recipients to total_count (DRAFT only -- see service-layer guard). */
const incrementTotalInScope = async (db, { id, tenantId, organizationId, count }) => {
    const result = await db.query(
        `UPDATE email_bulk_jobs SET total_count = total_count + $4
         WHERE id = $1 AND tenant_id = $2 AND organization_id = $3 AND status = 'DRAFT'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, count]
    );
    return result.rows[0] || null;
};

/** DRAFT -> QUEUED, once chunking is complete. */
const finalizeInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_bulk_jobs SET status = 'QUEUED', finalized_at = now()
         WHERE id = $1 AND tenant_id = $2 AND organization_id = $3 AND status = 'DRAFT'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

/** First recipient actually dispatched flips QUEUED -> PROCESSING (idempotent: only matches while still QUEUED). */
const markProcessingStartedInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_bulk_jobs SET status = 'PROCESSING', started_at = now()
         WHERE id = $1 AND tenant_id = $2 AND organization_id = $3 AND status = 'QUEUED'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

/**
 * Cancellation (spec: stop FUTURE unsent work, truthful counts -- never
 * "the campaign disappeared"). Valid from DRAFT/QUEUED/PROCESSING/PAUSED
 * only; a terminal job (COMPLETED/CANCELLED/FAILED) is left alone.
 */
const cancelInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_bulk_jobs SET status = 'CANCELLED', cancelled_at = now()
         WHERE id = $1 AND tenant_id = $2 AND organization_id = $3 AND status IN ('DRAFT', 'QUEUED', 'PROCESSING', 'PAUSED')
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

/**
 * Per-recipient-outcome counter bump + terminal-state detection, in one
 * statement: once every recipient has reached a terminal per-recipient
 * status (accepted+suppressed+failed+cancelled == total), the job itself
 * becomes COMPLETED (or stays CANCELLED if it already was -- the CASE
 * guards against a late-arriving chunk result flipping an already-cancelled
 * job "back" to completed).
 */
const applyRecipientOutcomeInScope = async (db, { id, tenantId, organizationId, outcome }) => {
    const column = { ACCEPTED: "accepted_count", SUPPRESSED: "suppressed_count", FAILED: "failed_count", CANCELLED: "cancelled_count" }[outcome];
    if (!column) throw new Error(`unknown bulk recipient outcome "${outcome}"`);
    const result = await db.query(
        `UPDATE email_bulk_jobs
         SET ${column} = ${column} + 1,
             status = CASE
                 WHEN status = 'CANCELLED' THEN 'CANCELLED'
                 WHEN (accepted_count + suppressed_count + failed_count + cancelled_count + 1) >= total_count THEN 'COMPLETED'
                 ELSE status
             END,
             completed_at = CASE
                 WHEN status != 'CANCELLED' AND (accepted_count + suppressed_count + failed_count + cancelled_count + 1) >= total_count THEN now()
                 ELSE completed_at
             END
         WHERE id = $1 AND tenant_id = $2 AND organization_id = $3
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

/** Bumps cancelled_count directly (bulk cancellation counts every not-yet-chunked recipient cancelled in one pass, not one-by-one through applyRecipientOutcomeInScope). */
const bumpCancelledCountInScope = async (db, { id, tenantId, organizationId, count }) => {
    if (count <= 0) return findByIdInScope(db, { id, tenantId, organizationId });
    const result = await db.query(`UPDATE email_bulk_jobs SET cancelled_count = cancelled_count + $4 WHERE id = $1 AND tenant_id = $2 AND organization_id = $3 RETURNING ${COLUMNS}`, [
        id,
        tenantId,
        organizationId,
        count,
    ]);
    return result.rows[0] || null;
};

const countActiveByTemplateInScope = async (db, { templateId, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT count(*)::int AS count FROM email_bulk_jobs
         WHERE template_id = $1 AND tenant_id = $2 AND organization_id = $3
           AND status IN ('DRAFT', 'QUEUED', 'PROCESSING', 'PAUSED')`,
        [templateId, tenantId, organizationId]
    );
    return result.rows[0].count;
};

module.exports = {
    insert,
    findByIdInScope,
    findByIdUnscoped,
    listInScope,
    countInScope,
    countActiveByTemplateInScope,
    incrementTotalInScope,
    finalizeInScope,
    markProcessingStartedInScope,
    cancelInScope,
    applyRecipientOutcomeInScope,
    bumpCancelledCountInScope,
};
