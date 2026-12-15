// Claims QUEUED email_bulk_chunks and publishes them to the "email-bulk"
// BullMQ queue -- structurally identical to outboxPublisher.service.js (see
// that file's own delivery-guarantee writeup; the same AT-LEAST-ONCE
// reasoning applies here verbatim: a claimed-then-crashed chunk becomes
// reclaimable once its claim goes stale, and the deterministic
// buildJobId.bulkChunk(chunkId) makes a duplicate Queue.add() a safe no-op).
const { createRepositories } = require("../repositories");
const { QUEUE_NAMES, JOB_NAMES, buildJobId } = require("../config/queues");

/**
 * @param {{ env: object, logger: object, db: object, queues: { get: (name:string) => { add: Function } }, repositories?: object, dispatcherId: string }} deps
 */
const createBulkChunkDispatcherService = ({ env, logger, db, queues, repositories = createRepositories(), dispatcherId }) => {
    const publishOne = async (chunk) => {
        try {
            const queue = queues.get(QUEUE_NAMES.BULK);
            await queue.add(
                JOB_NAMES.SEND_BULK_CHUNK,
                { chunkId: chunk.id, bulkJobId: chunk.bulk_job_id },
                { jobId: buildJobId.bulkChunk(chunk.id), attempts: env.EMAIL_BULK_CHUNK_MAX_ATTEMPTS, backoff: { type: "exponential", delay: env.EMAIL_OUTBOX_PUBLISH_RETRY_BASE_MS } }
            );
        } catch (error) {
            await repositories.bulkChunks.releaseClaim(db, { id: chunk.id, error: error.message });
            logger.warn("bulk_chunk.publish_failed", { chunkId: chunk.id, bulkJobId: chunk.bulk_job_id, error: error.message });
            return { published: false };
        }

        const marked = await repositories.bulkChunks.markPublished(db, { id: chunk.id });
        if (!marked) {
            // Cancelled between claim and this update -- the BullMQ job may
            // already be in Redis, which is fine: the chunk worker re-checks
            // the parent job's status before accepting any recipient.
            logger.info("bulk_chunk.publish_skipped_cancelled", { chunkId: chunk.id, bulkJobId: chunk.bulk_job_id });
            return { published: false, cancelled: true };
        }
        logger.info("bulk_chunk.published", { chunkId: chunk.id, bulkJobId: chunk.bulk_job_id, recipientCount: chunk.recipient_count });

        // First chunk of a job flips it QUEUED -> PROCESSING; a no-op for
        // every chunk after the first (the WHERE guard only matches once).
        await repositories.bulkJobs.markProcessingStartedInScope(db, { id: chunk.bulk_job_id, tenantId: chunk.tenant_id, organizationId: chunk.organization_id }).catch(() => null);
        return { published: true };
    };

    /** One polling tick: claim a bounded batch of chunks, publish each sequentially (bounded Redis pressure, same as the outbox publisher). */
    const tick = async () => {
        let claimed;
        try {
            claimed = await repositories.bulkChunks.claimQueued(db, { limit: env.EMAIL_BULK_CHUNK_DISPATCH_BATCH_SIZE, claimedBy: dispatcherId, staleMs: env.EMAIL_BULK_CHUNK_CLAIM_STALE_MS });
        } catch (error) {
            logger.warn("bulk_chunk.claim_failed", { error: error.message });
            return { claimed: 0, published: 0 };
        }
        if (!claimed.length) return { claimed: 0, published: 0 };

        let published = 0;
        for (const chunk of claimed) {
            const result = await publishOne(chunk);
            if (result.published) published += 1;
        }
        return { claimed: claimed.length, published };
    };

    return { tick };
};

module.exports = { createBulkChunkDispatcherService };
