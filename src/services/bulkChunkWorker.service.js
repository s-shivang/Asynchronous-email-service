// Consumes "send-bulk-chunk" BullMQ jobs (email-bulk queue). For each
// still-PENDING recipient in the chunk, calls the EXACT SAME
// emailAcceptance.service.js#accept() a single-send request goes through --
// suppression, idempotency, provider/sender selection, retry, and DLQ are
// all the ordinary Email Service pipeline, never a bulk-only shortcut
// around any of them (Workstream 5 spec).
//
// Resumable/idempotent by construction, at TWO layers:
//   1. email_bulk_recipients.status is only ever written from PENDING (see
//      bulkRecipient.repository.js#applyOutcomeInScope's own WHERE guard)
//      -- a recipient already resolved by an earlier, crashed attempt at
//      this same chunk is simply skipped on retry.
//   2. Each recipient's accept() call carries a STABLE, deterministic
//      idempotency key (`bulk-<bulkJobId>-recipient-<bulkRecipientId>`) --
//      even in the narrow crash window between accept() succeeding and
//      layer 1 committing, retrying accept() with the same key REPLAYS the
//      already-created email_messages row rather than creating a second one.
const crypto = require("crypto");
const { createRepositories } = require("../repositories");
const { createEmailAcceptanceService } = require("./emailAcceptance.service");
const { parseEmailAddress } = require("../utils/emailAddress");

const buildRecipientIdempotencyKey = (bulkJobId, bulkRecipientId) => `bulk-${bulkJobId}-recipient-${bulkRecipientId}`;

/**
 * @param {{ env: object, logger: object, db: object, repositories?: object, emailAcceptanceService?: object }} deps
 */
const createBulkChunkWorkerService = ({ env, logger, db, repositories = createRepositories(), emailAcceptanceService = createEmailAcceptanceService({ env, logger, db, repositories }) }) => {
    /**
     * One recipient. Never throws for an ordinary, expected outcome
     * (suppressed, invalid template data, rate-limited) -- those are all
     * recorded as this recipient's own terminal status so one bad recipient
     * never aborts the rest of the chunk. Only a genuinely unexpected error
     * (a bug, a DB outage) propagates, which is exactly what should abort
     * this chunk attempt and let BullMQ's own retry (EMAIL_BULK_CHUNK_MAX_ATTEMPTS)
     * pick it back up.
     */
    const processRecipient = async (recipient, job) => {
        const email = parseEmailAddress(recipient.email_address);
        // The snapshot only ever stored addresses that were already valid at
        // upload time (buildAddRecipientsSchema's own emailField) -- a parse
        // failure here would mean stored data corruption, not a normal
        // outcome, so it is treated the same as any other unexpected error
        // below (never silently marked FAILED).
        if (!email.ok) throw new Error(`stored recipient ${recipient.id} has an unparseable email address`);

        const scope = {
            tenantId: job.tenant_id,
            organizationId: job.organization_id,
            userId: job.user_id,
            actorType: job.actor_type,
            softwareId: null,
            caller: job.caller,
            authType: null,
            idempotencyKey: buildRecipientIdempotencyKey(job.id, recipient.id),
        };
        const body = {
            template_code: job.template_code,
            data: recipient.template_data || {},
            recipients: [{ type: "to", email, name: recipient.recipient_name || undefined }],
            priority: "bulk",
            classification: "BULK",
            sender_identity_id: job.sender_identity_id ?? undefined,
            provider_config_id: job.provider_config_id ?? undefined,
            metadata: { bulk_job_id: String(job.id), bulk_recipient_id: String(recipient.id) },
        };

        try {
            const outcome = await emailAcceptanceService.accept({ scope, body, requestId: crypto.randomUUID() });
            await repositories.bulkRecipients.applyOutcomeInScope(db, { id: recipient.id, tenantId: job.tenant_id, organizationId: job.organization_id, status: "ACCEPTED", emailId: outcome.emailId });
            return "ACCEPTED";
        } catch (error) {
            if (error && error.name === "AppError") {
                const status = error.code === "SUPPRESSED" ? "SUPPRESSED" : "FAILED";
                await repositories.bulkRecipients.applyOutcomeInScope(db, {
                    id: recipient.id,
                    tenantId: job.tenant_id,
                    organizationId: job.organization_id,
                    status,
                    errorCode: error.code,
                    errorMessage: error.message,
                });
                return status;
            }
            // Genuinely unexpected (DB outage, programming error) -- never
            // silently swallowed as a per-recipient FAILED; propagate so
            // this chunk attempt fails and BullMQ retries the whole chunk
            // (already-resolved recipients are skipped on retry, see the
            // module doc comment above).
            throw error;
        }
    };

    /** @param {{ data: { chunkId: string, bulkJobId: string } }} job */
    const processJob = async (job) => {
        const { chunkId } = job.data;
        const chunk = await repositories.bulkChunks.findByIdUnscoped(db, { id: chunkId });
        if (!chunk) {
            logger.warn("bulk_chunk_worker.chunk_missing", { chunkId });
            return { skipped: true };
        }
        if (chunk.status === "COMPLETED") {
            // A duplicate delivery of an already-fully-processed chunk job
            // (BullMQ redelivered a stalled job it actually finished) --
            // recognized and skipped rather than re-scanning for
            // (correctly) zero PENDING recipients every time.
            return { chunkId, alreadyCompleted: true };
        }

        const bulkJob = await repositories.bulkJobs.findByIdUnscoped(db, { id: chunk.bulk_job_id });
        if (!bulkJob) {
            logger.warn("bulk_chunk_worker.job_missing", { chunkId, bulkJobId: chunk.bulk_job_id });
            await repositories.bulkChunks.markFailed(db, { id: chunkId, error: "parent bulk job no longer exists" });
            return { skipped: true };
        }

        await repositories.bulkChunks.markProcessingStarted(db, { id: chunkId });

        let accepted = 0;
        let suppressed = 0;
        let failed = 0;
        let cancelled = 0;

        // eslint-disable-next-line no-constant-condition
        while (true) {
            // Re-checked EVERY page, not just once at the top: a cancellation
            // landing mid-chunk must stop future recipients in THIS chunk
            // too, not just future chunks (spec: "cancellation should stop
            // future unsent work").
            const currentJob = await repositories.bulkJobs.findByIdUnscoped(db, { id: bulkJob.id });
            if (currentJob && currentJob.status === "CANCELLED") {
                const cancelledRows = await repositories.bulkRecipients.cancelPendingByChunk(db, { chunkId, tenantId: bulkJob.tenant_id, organizationId: bulkJob.organization_id });
                for (const row of cancelledRows) {
                    await repositories.bulkJobs.applyRecipientOutcomeInScope(db, { id: bulkJob.id, tenantId: bulkJob.tenant_id, organizationId: bulkJob.organization_id, outcome: "CANCELLED" });
                    cancelled += 1;
                }
                logger.info("bulk_chunk_worker.chunk_cancelled", { chunkId, bulkJobId: bulkJob.id, cancelled: cancelledRows.length });
                break;
            }

            const batch = await repositories.bulkRecipients.listPendingByChunk(db, { chunkId, limit: 50 });
            if (!batch.length) break;

            for (const recipient of batch) {
                const outcome = await processRecipient(recipient, currentJob || bulkJob);
                await repositories.bulkJobs.applyRecipientOutcomeInScope(db, { id: bulkJob.id, tenantId: bulkJob.tenant_id, organizationId: bulkJob.organization_id, outcome });
                if (outcome === "ACCEPTED") accepted += 1;
                else if (outcome === "SUPPRESSED") suppressed += 1;
                else if (outcome === "FAILED") failed += 1;
                else if (outcome === "CANCELLED") cancelled += 1;
            }
        }

        await repositories.bulkChunks.markCompleted(db, { id: chunkId });
        logger.info("bulk_chunk_worker.chunk_completed", { chunkId, bulkJobId: bulkJob.id, accepted, suppressed, failed, cancelled });
        return { chunkId, accepted, suppressed, failed, cancelled };
    };

    return { processJob, processRecipient, buildRecipientIdempotencyKey };
};

module.exports = { createBulkChunkWorkerService, buildRecipientIdempotencyKey };
