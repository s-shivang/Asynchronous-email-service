// email_bulk_recipients (Workstream 5): the durable audience snapshot.
const COLUMNS = `
    id, bulk_job_id, tenant_id, organization_id, seq, email_address, normalized_email, recipient_name,
    template_data, chunk_id, status, email_id, error_code, error_message, processed_at, created_at`;

/** Bulk-inserts one bounded upload batch (see EMAIL_BULK_MAX_RECIPIENTS_PER_REQUEST), `seq` continuing from the job's current total_count so repeated calls append rather than collide. */
const insertBatch = async (db, { bulkJobId, tenantId, organizationId, startSeq, recipients }) => {
    if (!recipients.length) return [];
    const values = [];
    const params = [];
    recipients.forEach((recipient, index) => {
        const base = params.length;
        values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}::jsonb)`);
        params.push(bulkJobId, tenantId, organizationId, startSeq + index, recipient.email, recipient.normalized, recipient.name ?? null, JSON.stringify(recipient.templateData ?? null));
    });
    const result = await db.query(
        `INSERT INTO email_bulk_recipients (bulk_job_id, tenant_id, organization_id, seq, email_address, normalized_email, recipient_name, template_data)
         VALUES ${values.join(", ")}
         RETURNING ${COLUMNS}`,
        params
    );
    return result.rows;
};

/** Every PENDING recipient of a job, oldest-seq-first, paginated -- used by chunking (never one giant in-memory fetch of all rows at once). */
const listPendingByJobInScope = async (db, { bulkJobId, tenantId, organizationId, limit, afterSeq = -1 }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_bulk_recipients
         WHERE bulk_job_id = $1 AND tenant_id = $2 AND organization_id = $3 AND status = 'PENDING' AND chunk_id IS NULL AND seq > $4
         ORDER BY seq ASC
         LIMIT $5`,
        [bulkJobId, tenantId, organizationId, afterSeq, limit]
    );
    return result.rows;
};

/** Assigns a bounded batch of recipient ids to one chunk (chunking itself never touches recipient CONTENT, only this pointer). */
const assignChunkInScope = async (db, { ids, chunkId, tenantId, organizationId }) => {
    if (!ids.length) return 0;
    const result = await db.query(`UPDATE email_bulk_recipients SET chunk_id = $1 WHERE id = ANY($2::bigint[]) AND tenant_id = $3 AND organization_id = $4 AND chunk_id IS NULL`, [
        chunkId,
        ids,
        tenantId,
        organizationId,
    ]);
    return result.rowCount;
};

/** A chunk's own still-unprocessed recipients -- what the chunk worker actually iterates. Resuming a crashed/retried chunk job naturally sees only what's left. */
const listPendingByChunk = async (db, { chunkId, limit }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_bulk_recipients WHERE chunk_id = $1 AND status = 'PENDING' ORDER BY seq ASC LIMIT $2`, [chunkId, limit]);
    return result.rows;
};

/**
 * Records one recipient's terminal outcome, guarded by `WHERE status =
 * 'PENDING'` -- the idempotency guard that makes re-running a chunk safe:
 * a recipient already resolved (by an earlier, crashed attempt at this same
 * chunk) simply matches zero rows here and is skipped.
 */
const applyOutcomeInScope = async (db, { id, tenantId, organizationId, status, emailId, errorCode, errorMessage }) => {
    const result = await db.query(
        `UPDATE email_bulk_recipients
         SET status = $4, email_id = $5, error_code = $6, error_message = $7, processed_at = now()
         WHERE id = $1 AND tenant_id = $2 AND organization_id = $3 AND status = 'PENDING'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, status, emailId ?? null, errorCode ?? null, errorMessage ?? null]
    );
    return result.rows[0] || null;
};

/**
 * Cancellation: every recipient not yet DISPATCHED becomes CANCELLED in
 * bulk, immediately, at cancel time -- "not yet dispatched" means either
 * never chunked at all (chunk_id IS NULL) or sitting in a chunk that is
 * still QUEUED (the dispatcher has not published it to BullMQ yet, so the
 * job's own status flip to CANCELLED -- which claimQueued's own `j.status
 * IN ('QUEUED','PROCESSING')` filter checks -- is what stops it from EVER
 * being published). A chunk already PUBLISHED/PROCESSING is a genuine race
 * (a worker may already be mid-chunk) and is resolved instead by the
 * worker's own live per-page re-check of the job's status
 * (bulkChunkWorker.service.js), never by this bulk pass.
 */
const cancelPendingUndispatchedInScope = async (db, { bulkJobId, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_bulk_recipients r SET status = 'CANCELLED', processed_at = now()
         WHERE r.bulk_job_id = $1 AND r.tenant_id = $2 AND r.organization_id = $3 AND r.status = 'PENDING'
           AND (r.chunk_id IS NULL OR EXISTS (SELECT 1 FROM email_bulk_chunks c WHERE c.id = r.chunk_id AND c.status = 'QUEUED'))
         RETURNING r.id`,
        [bulkJobId, tenantId, organizationId]
    );
    return result.rowCount;
};

/** Every PENDING recipient of a chunk whose parent job was cancelled AFTER the chunk was already published -- these still need a terminal outcome + counter bump, but must never be accepted. */
const cancelPendingByChunk = async (db, { chunkId, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_bulk_recipients SET status = 'CANCELLED', processed_at = now()
         WHERE chunk_id = $1 AND tenant_id = $2 AND organization_id = $3 AND status = 'PENDING'
         RETURNING ${COLUMNS}`,
        [chunkId, tenantId, organizationId]
    );
    return result.rows;
};

const countByJobInScope = async (db, { bulkJobId, tenantId, organizationId }) => {
    const result = await db.query(`SELECT count(*)::int AS count FROM email_bulk_recipients WHERE bulk_job_id = $1 AND tenant_id = $2 AND organization_id = $3`, [bulkJobId, tenantId, organizationId]);
    return result.rows[0].count;
};

module.exports = {
    insertBatch,
    listPendingByJobInScope,
    assignChunkInScope,
    listPendingByChunk,
    applyOutcomeInScope,
    cancelPendingUndispatchedInScope,
    cancelPendingByChunk,
    countByJobInScope,
};
