// email_bulk_chunks (Workstream 5). Mirrors outbox.repository.js's
// PENDING/PUBLISHED claim shape (see that file's own doc comment) --
// QUEUED here plays PENDING's role.
const COLUMNS = `
    id, bulk_job_id, chunk_index, recipient_count, status,
    claimed_by, claimed_at, published_at, started_at, completed_at, last_error, created_at, updated_at`;

const insert = async (db, { bulkJobId, chunkIndex, recipientCount }) => {
    const result = await db.query(
        `INSERT INTO email_bulk_chunks (bulk_job_id, chunk_index, recipient_count) VALUES ($1,$2,$3) RETURNING ${COLUMNS}`,
        [bulkJobId, chunkIndex, recipientCount]
    );
    return result.rows[0];
};

/** Highest chunk_index already assigned for a job -- lets chunking resume correctly if it was interrupted partway through a very large audience. */
const maxChunkIndexForJob = async (db, { bulkJobId }) => {
    const result = await db.query(`SELECT COALESCE(MAX(chunk_index), -1) AS max_index FROM email_bulk_chunks WHERE bulk_job_id = $1`, [bulkJobId]);
    return result.rows[0].max_index;
};

const findByIdUnscoped = async (db, { id }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_bulk_chunks WHERE id = $1`, [id]);
    return result.rows[0] || null;
};

const listByJobInScope = async (db, { bulkJobId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_bulk_chunks WHERE bulk_job_id = $1 ORDER BY chunk_index ASC`, [bulkJobId]);
    return result.rows;
};

/**
 * Atomically claim up to `limit` dispatchable chunks: QUEUED and belonging
 * to a job that is still QUEUED or PROCESSING (never PAUSED/CANCELLED/DRAFT)
 * -- same SELECT...FOR UPDATE SKIP LOCKED shape as
 * outbox.repository.js#claimPending, including the stale-claim reclaim.
 */
const claimQueued = async (db, { limit, claimedBy, staleMs }) => {
    const result = await db.query(
        `UPDATE email_bulk_chunks
         SET claimed_by = $2, claimed_at = now()
         WHERE id IN (
             SELECT c.id FROM email_bulk_chunks c
             JOIN email_bulk_jobs j ON j.id = c.bulk_job_id
             WHERE c.status = 'QUEUED'
               AND j.status IN ('QUEUED', 'PROCESSING')
               AND (c.claimed_at IS NULL OR c.claimed_at < now() - ($3 || ' milliseconds')::interval)
             ORDER BY c.id
             LIMIT $1
             FOR UPDATE OF c SKIP LOCKED
         )
         RETURNING id, bulk_job_id, chunk_index, recipient_count,
             (SELECT tenant_id FROM email_bulk_jobs WHERE id = email_bulk_chunks.bulk_job_id) AS tenant_id,
             (SELECT organization_id FROM email_bulk_jobs WHERE id = email_bulk_chunks.bulk_job_id) AS organization_id`,
        [limit, claimedBy, String(staleMs)]
    );
    return result.rows;
};

/** QUEUED -> PUBLISHED after a successful BullMQ Queue.add(). `status = 'QUEUED'` guards a concurrent cancellation the same way markPublished does for the outbox. */
const markPublished = async (db, { id }) => {
    const result = await db.query(
        `UPDATE email_bulk_chunks SET status = 'PUBLISHED', published_at = now(), claimed_by = NULL, claimed_at = NULL WHERE id = $1 AND status = 'QUEUED' RETURNING ${COLUMNS}`,
        [id]
    );
    return result.rows[0] || null;
};

/** Release a claim after a failed publish attempt (Redis unreachable, etc.) so the next dispatcher tick retries it. */
const releaseClaim = async (db, { id, error }) => {
    const result = await db.query(`UPDATE email_bulk_chunks SET claimed_by = NULL, claimed_at = NULL, last_error = $2 WHERE id = $1 AND status = 'QUEUED' RETURNING ${COLUMNS}`, [id, error || null]);
    return result.rows[0] || null;
};

const markProcessingStarted = async (db, { id }) => {
    const result = await db.query(`UPDATE email_bulk_chunks SET status = 'PROCESSING', started_at = COALESCE(started_at, now()) WHERE id = $1 AND status IN ('PUBLISHED', 'PROCESSING') RETURNING ${COLUMNS}`, [id]);
    return result.rows[0] || null;
};

const markCompleted = async (db, { id }) => {
    const result = await db.query(`UPDATE email_bulk_chunks SET status = 'COMPLETED', completed_at = now() WHERE id = $1 RETURNING ${COLUMNS}`, [id]);
    return result.rows[0] || null;
};

const markFailed = async (db, { id, error }) => {
    const result = await db.query(`UPDATE email_bulk_chunks SET status = 'FAILED', completed_at = now(), last_error = $2 WHERE id = $1 RETURNING ${COLUMNS}`, [id, error || null]);
    return result.rows[0] || null;
};

module.exports = {
    insert,
    maxChunkIndexForJob,
    findByIdUnscoped,
    listByJobInScope,
    claimQueued,
    markPublished,
    releaseClaim,
    markProcessingStarted,
    markCompleted,
    markFailed,
};
