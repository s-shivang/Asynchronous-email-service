// Bulk job lifecycle (Workstream 5): create (DRAFT) -> upload recipients in
// bounded batches -> finalize (snapshot is locked, chunked, job becomes
// QUEUED for bulkChunkDispatcher.service.js) -> cancel (truthful counts,
// never a single flattened "cancelled" outcome -- see cancel()'s own doc
// comment).
//
// Deliberately does NOT touch email_messages/email_recipients/email_outbox
// itself -- that happens per-recipient, later, inside
// bulkChunkWorker.service.js via the SAME emailAcceptance.service.js#accept()
// every other send goes through (suppression, idempotency, provider
// selection, retry, DLQ all shared, never a bulk-only shortcut).
const { AppError } = require("../errors/AppError");
const { createRepositories } = require("../repositories");
const { createTemplateResolver, TemplateResolutionError } = require("../templates/templateResolver");

/**
 * @param {{ env: object, logger: object, db: object, repositories?: object, templateResolver?: object }} deps
 */
const createBulkJobService = ({ env, logger, db, repositories = createRepositories(), templateResolver = createTemplateResolver({ db, repositories }) }) => {
    const presentJob = (row) => ({
        id: row.id,
        tenant_id: row.tenant_id,
        organization_id: row.organization_id,
        display_name: row.display_name,
        template_code: row.template_code,
        sender_identity_id: row.sender_identity_id,
        provider_config_id: row.provider_config_id,
        status: row.status,
        chunk_size: row.chunk_size,
        counts: {
            total: row.total_count,
            queued: Math.max(row.total_count - row.accepted_count - row.suppressed_count - row.failed_count - row.cancelled_count, 0),
            accepted: row.accepted_count,
            suppressed: row.suppressed_count,
            failed: row.failed_count,
            cancelled: row.cancelled_count,
        },
        error_message: row.error_message,
        finalized_at: row.finalized_at,
        started_at: row.started_at,
        completed_at: row.completed_at,
        cancelled_at: row.cancelled_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
    });

    /**
     * Creates the DRAFT job shell. The template is resolved and LOCKED now
     * (template_id/template_version_id), exactly like a single-send message
     * -- a campaign that runs for hours must never have its content change
     * mid-flight because someone published a new template version.
     */
    const create = async ({ scope, body }) => {
        let resolved;
        try {
            resolved = await templateResolver.resolve({ tenantId: scope.tenantId, organizationId: scope.organizationId, templateCode: body.template_code });
        } catch (error) {
            if (error instanceof TemplateResolutionError) {
                throw AppError.unprocessable(error.message, [{ path: "template_code", message: error.message }]);
            }
            throw error;
        }

        if (body.sender_identity_id) {
            const sender = await repositories.senderIdentities.findByIdInScope(db, { id: body.sender_identity_id, tenantId: scope.tenantId, organizationId: scope.organizationId });
            if (!sender) throw AppError.unprocessable("sender_identity_id does not exist in this scope", [{ path: "sender_identity_id", message: "not found" }]);
        }
        if (body.provider_config_id) {
            const config = await repositories.providerConfigs.findByIdInScope(db, { id: body.provider_config_id, tenantId: scope.tenantId, organizationId: scope.organizationId });
            if (!config) throw AppError.unprocessable("provider_config_id does not exist in this scope", [{ path: "provider_config_id", message: "not found" }]);
        }

        const row = await repositories.bulkJobs.insert(db, {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            userId: scope.userId,
            actorType: scope.actorType,
            caller: scope.caller,
            displayName: body.display_name,
            templateCode: body.template_code,
            templateId: resolved.template.id,
            templateVersionId: resolved.version.id,
            senderIdentityId: body.sender_identity_id ?? null,
            providerConfigId: body.provider_config_id ?? null,
            status: "DRAFT",
            chunkSize: env.EMAIL_BULK_CHUNK_SIZE,
        });

        logger.info("bulk_job.created", { bulkJobId: row.id, tenantId: scope.tenantId, organizationId: scope.organizationId, templateCode: body.template_code });
        return presentJob(row);
    };

    /**
     * Appends one bounded batch of recipients to the DRAFT snapshot.
     * DRAFT-only (bulkJobs.incrementTotalInScope's own WHERE guard) -- once
     * finalized, the audience is locked; no new recipient can be added to a
     * job that may already be mid-dispatch.
     */
    const addRecipients = async ({ id, scope, recipients }) => {
        const job = await repositories.bulkJobs.findByIdInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        if (!job) throw AppError.notFound("Bulk job not found");
        if (job.status !== "DRAFT") throw AppError.unprocessable(`cannot add recipients to a job in status ${job.status} -- only DRAFT accepts uploads`);

        const projected = job.total_count + recipients.length;
        if (projected > env.EMAIL_BULK_MAX_RECIPIENTS_PER_JOB) {
            throw AppError.unprocessable(`this upload would bring the job to ${projected} recipients, exceeding the ${env.EMAIL_BULK_MAX_RECIPIENTS_PER_JOB} per-job limit`);
        }

        const rows = recipients.map((r) => ({ email: r.email.address, normalized: r.email.normalized, name: r.name, templateData: r.data ?? null }));
        const inserted = await repositories.bulkRecipients.insertBatch(db, { bulkJobId: id, tenantId: scope.tenantId, organizationId: scope.organizationId, startSeq: job.total_count, recipients: rows });
        const updated = await repositories.bulkJobs.incrementTotalInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId, count: inserted.length });

        logger.info("bulk_job.recipients_uploaded", { bulkJobId: id, tenantId: scope.tenantId, organizationId: scope.organizationId, count: inserted.length, totalCount: updated.total_count });
        return presentJob(updated);
    };

    /**
     * Locks the audience and splits it into bounded, resumable chunks
     * (never one giant transaction over the whole snapshot -- spec: "don't
     * create a single transaction containing 100,000 messages"). Safe to
     * call again if interrupted partway through a very large audience:
     * chunking only ever claims recipients still unassigned
     * (chunk_id IS NULL), and resumes numbering from the highest existing
     * chunk_index for this job.
     */
    const finalize = async ({ id, scope }) => {
        const job = await repositories.bulkJobs.findByIdInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        if (!job) throw AppError.notFound("Bulk job not found");
        if (job.status !== "DRAFT") throw AppError.unprocessable(`cannot finalize a job in status ${job.status} -- only DRAFT can be finalized`);
        if (job.total_count === 0) throw AppError.unprocessable("cannot finalize a job with no recipients uploaded");

        let nextChunkIndex = (await repositories.bulkChunks.maxChunkIndexForJob(db, { bulkJobId: id })) + 1;
        let chunked = 0;
        // eslint-disable-next-line no-constant-condition
        while (true) {
            const batch = await repositories.bulkRecipients.listPendingByJobInScope(db, { bulkJobId: id, tenantId: scope.tenantId, organizationId: scope.organizationId, limit: job.chunk_size });
            if (!batch.length) break;

            await db.withTransaction(async (client) => {
                const chunk = await repositories.bulkChunks.insert(client, { bulkJobId: id, chunkIndex: nextChunkIndex, recipientCount: batch.length });
                await repositories.bulkRecipients.assignChunkInScope(client, { ids: batch.map((r) => r.id), chunkId: chunk.id, tenantId: scope.tenantId, organizationId: scope.organizationId });
            });
            nextChunkIndex += 1;
            chunked += batch.length;
        }

        const finalized = await repositories.bulkJobs.finalizeInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        logger.info("bulk_job.finalized", { bulkJobId: id, tenantId: scope.tenantId, organizationId: scope.organizationId, totalCount: job.total_count, chunkCount: nextChunkIndex, chunkedThisCall: chunked });
        return presentJob(finalized);
    };

    const getById = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.bulkJobs.findByIdInScope(db, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Bulk job not found");
        return presentJob(row);
    };

    /** Same { items, pagination: {page, limit, total, total_pages} } contract every other admin list in this service uses (see suppression.service.js#list). */
    const list = async ({ tenantId, organizationId, page = 1, limit = env.EMAIL_ADMIN_LIST_DEFAULT_LIMIT }) => {
        const boundedLimit = Math.min(Math.max(1, limit), env.EMAIL_ADMIN_LIST_MAX_LIMIT);
        const boundedPage = Math.max(1, page);
        const offset = (boundedPage - 1) * boundedLimit;
        const [rows, total] = await Promise.all([
            repositories.bulkJobs.listInScope(db, { tenantId, organizationId, limit: boundedLimit, offset }),
            repositories.bulkJobs.countInScope(db, { tenantId, organizationId }),
        ]);
        return { items: rows.map(presentJob), pagination: { page: boundedPage, limit: boundedLimit, total, total_pages: Math.max(1, Math.ceil(total / boundedLimit)) } };
    };

    /**
     * Cancellation stops FUTURE unsent work; it cannot recall a recipient
     * already handed to a provider (spec: truthful counts, e.g. "already
     * submitted: 1,420 / cancelled before submission: 8,580", never
     * "campaign cancelled" as though every message vanished).
     *
     * Two categories of "future work" are stopped, distinctly:
     *   1. Every recipient not yet dispatched (never chunked, or sitting in
     *      a chunk still QUEUED/never published) -- cancelled immediately,
     *      in bulk, right here (see cancelPendingUndispatchedInScope's own
     *      doc comment).
     *   2. A recipient inside a chunk that is already PUBLISHED/PROCESSING
     *      -- a genuine in-flight race a bulk pass here cannot safely
     *      resolve (a worker may be mid-accept() for it right now).
     *      bulkChunkWorker.service.js re-checks the job's status before
     *      EVERY page of recipients it processes, cancelling any
     *      still-PENDING ones in that chunk rather than accepting them. A
     *      recipient the worker had already called accept() for before the
     *      cancellation landed is already a real, durable email_messages
     *      row -- untouched, exactly as "cannot recall already-submitted
     *      work" requires.
     */
    const cancel = async ({ id, scope }) => {
        const job = await repositories.bulkJobs.cancelInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        if (!job) {
            // Either it doesn't exist, or it's already in a terminal state --
            // distinguish those two for a clean 404 vs. a clean no-op reread.
            const existing = await repositories.bulkJobs.findByIdInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
            if (!existing) throw AppError.notFound("Bulk job not found");
            return presentJob(existing);
        }

        const cancelledCount = await repositories.bulkRecipients.cancelPendingUndispatchedInScope(db, { bulkJobId: id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        const withCounts = await repositories.bulkJobs.bumpCancelledCountInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId, count: cancelledCount });

        logger.info("bulk_job.cancelled", { bulkJobId: id, tenantId: scope.tenantId, organizationId: scope.organizationId, cancelledCount });
        return presentJob(withCounts || job);
    };

    return { create, addRecipients, finalize, getById, list, cancel };
};

module.exports = { createBulkJobService };
