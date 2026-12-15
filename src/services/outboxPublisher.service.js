const { createRepositories } = require("../repositories");

// Backoff for a PUBLISH attempt (Redis/DB blip), independent of the
// business retry schedule in src/retry/ (which governs delivery-attempt
// retries, not outbox-publish retries). Simple bounded exponential, no
// jitter needed here -- publish attempts are cheap and frequent (bounded by
// the poll interval) rather than expensive provider calls.
const computeOutboxBackoffMs = (attemptNumber, { EMAIL_OUTBOX_PUBLISH_RETRY_BASE_MS, EMAIL_OUTBOX_PUBLISH_RETRY_MAX_MS }) =>
    Math.min(EMAIL_OUTBOX_PUBLISH_RETRY_BASE_MS * 2 ** Math.max(attemptNumber - 1, 0), EMAIL_OUTBOX_PUBLISH_RETRY_MAX_MS);

/**
 * Claims PENDING outbox rows and publishes them to BullMQ.
 *
 * Delivery guarantee: AT-LEAST-ONCE. A claimed row is published to Redis
 * with a deterministic, stable job id (docs/phase-3-queue-reliability.md
 * "BullMQ job id scheme"); the row is marked PUBLISHED only after Queue.add()
 * succeeds, and only if it is still PENDING (a concurrent cancellation wins
 * cleanly). If the process crashes at any point -- before claiming, between
 * claiming and Queue.add(), or between Queue.add() and the PUBLISHED mark --
 * the row is durably recoverable: it either never left PENDING, or its claim
 * becomes stale and is reclaimed by the next tick (this or another publisher
 * process). Because the job id never changes for a given outbox row, a
 * resulting duplicate Queue.add() for the same row is a safe no-op in
 * BullMQ's own terms; the worker's PostgreSQL state guard
 * (email_messages.status IN ('QUEUED','RETRY_WAIT')) is the layer that makes
 * even a genuinely duplicate delivery of the underlying job execute at most
 * once. PostgreSQL, not Redis, remains the source of truth throughout.
 *
 * @param {{ env: object, logger: object, db: object, queues: { get: (name:string) => { add: Function } },
 *           repositories?: object, publisherId: string }} deps
 */
const createOutboxPublisherService = ({ env, logger, db, queues, repositories = createRepositories(), publisherId }) => {
    let lastDegradedLogAt = 0;

    const logDegraded = (event, meta) => {
        const now = Date.now();
        if (now - lastDegradedLogAt >= env.EMAIL_OUTBOX_DEGRADED_LOG_INTERVAL_MS) {
            lastDegradedLogAt = now;
            logger.warn(event, meta);
        } else {
            logger.debug(event, meta);
        }
    };

    const handlePublishFailure = async (row, error) => {
        const delayMs = computeOutboxBackoffMs(row.attempt_count + 1, env);
        const updated = await repositories.outbox.recordPublishFailure(db, {
            id: row.id,
            tenantId: row.tenant_id,
            organizationId: row.organization_id,
            error: error.message,
            availableAt: new Date(Date.now() + delayMs),
            maxAttempts: env.EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS,
        });
        logDegraded("outbox.publish_failed", {
            outboxId: row.id,
            emailId: row.email_id,
            queueName: row.queue_name,
            error: error.message,
            nextStatus: updated ? updated.status : "already-resolved",
            retryInMs: delayMs,
        });
    };

    const publishOne = async (row) => {
        const jobPayload = {
            emailId: row.email_id,
            tenantId: row.tenant_id,
            organizationId: row.organization_id,
            queueName: row.queue_name,
            outboxId: row.id,
        };

        try {
            const queue = queues.get(row.queue_name);
            await queue.add(row.job_name, jobPayload, { jobId: row.job_id });
        } catch (error) {
            await handlePublishFailure(row, error);
            return { published: false };
        }

        try {
            const marked = await repositories.outbox.markPublished(db, { id: row.id, tenantId: row.tenant_id, organizationId: row.organization_id });
            if (!marked) {
                // Cancelled between claim and this update: the job may already
                // be in Redis, which is fine -- the worker checks
                // email_messages.status and will not send.
                logger.info("outbox.publish_skipped_cancelled", { outboxId: row.id, emailId: row.email_id, queueName: row.queue_name, jobId: row.job_id });
                return { published: false, cancelled: true };
            }
            logger.info("outbox.published", { outboxId: row.id, emailId: row.email_id, queueName: row.queue_name, jobId: row.job_id, publishedAt: marked.published_at });
            return { published: true };
        } catch (error) {
            // Queue.add() already succeeded; only the DB mark failed. Release
            // the claim so a later tick retries the mark (or a harmless
            // re-add) -- never treat this as if the job were never queued.
            await handlePublishFailure(row, error);
            return { published: false };
        }
    };

    /** One polling tick: claim a bounded batch, publish each sequentially. */
    const tick = async () => {
        let claimed;
        try {
            claimed = await repositories.outbox.claimPending(db, {
                limit: env.EMAIL_OUTBOX_BATCH_SIZE,
                claimedBy: publisherId,
                staleMs: env.EMAIL_OUTBOX_CLAIM_STALE_MS,
            });
        } catch (error) {
            logDegraded("outbox.claim_failed", { error: error.message });
            return { claimed: 0, published: 0 };
        }

        if (!claimed.length) return { claimed: 0, published: 0 };
        logger.debug("outbox.claimed", { count: claimed.length, publisherId });

        let published = 0;
        for (const row of claimed) {
            // Sequential on purpose: bounded batch, minimal Redis concurrency pressure.
            const result = await publishOne(row);
            if (result.published) published += 1;
        }
        return { claimed: claimed.length, published };
    };

    return { tick, computeOutboxBackoffMs: (attemptNumber) => computeOutboxBackoffMs(attemptNumber, env) };
};

module.exports = { createOutboxPublisherService, computeOutboxBackoffMs };
