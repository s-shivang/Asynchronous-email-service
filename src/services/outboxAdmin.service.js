// Outbox admin visibility + PUBLISH_FAILED recovery (Phase 13 hardening --
// see outbox.repository.js's own header comment for the gap this closes:
// there was no operational path back from PUBLISH_FAILED at all before this
// file existed).
const { AppError } = require("../errors/AppError");
const { createRepositories } = require("../repositories");

const present = (row) => ({
    id: row.id,
    email_id: row.email_id,
    tenant_id: row.tenant_id,
    organization_id: row.organization_id,
    queue_name: row.queue_name,
    job_name: row.job_name,
    job_id: row.job_id,
    status: row.status,
    available_at: row.available_at,
    published_at: row.published_at,
    cancelled_at: row.cancelled_at,
    attempt_count: row.attempt_count,
    last_error: row.last_error,
    created_at: row.created_at,
    updated_at: row.updated_at,
});

// A message this far along (past acceptance, an outbox row exists) can only
// safely be retried while it's still in one of these -- mirrors
// email.repository.js's own CANCELLABLE_STATUSES/CLAIMABLE_STATUSES (a
// message stuck behind a PUBLISH_FAILED outbox row was never claimed by a
// worker, so it can only be QUEUED or RETRY_WAIT; CANCELLED means the
// caller withdrew it, and retrying its outbox row would resurrect a send
// the caller explicitly cancelled).
const RETRYABLE_MESSAGE_STATUSES = Object.freeze(["QUEUED", "RETRY_WAIT"]);

/**
 * @param {{ env: { EMAIL_ADMIN_LIST_DEFAULT_LIMIT: number, EMAIL_ADMIN_LIST_MAX_LIMIT: number }, logger: object, db: object, repositories?: object }} deps
 */
const createOutboxAdminService = ({ env, logger, db, repositories = createRepositories() }) => {
    const defaultLimit = env.EMAIL_ADMIN_LIST_DEFAULT_LIMIT;
    const maxLimit = env.EMAIL_ADMIN_LIST_MAX_LIMIT;

    const getById = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.outbox.findByIdInScope(db, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Outbox entry not found");
        return present(row);
    };

    const list = async ({ tenantId, organizationId, filters, page = 1, limit = defaultLimit }) => {
        const boundedLimit = Math.min(Math.max(1, limit), maxLimit);
        const boundedPage = Math.max(1, page);
        const offset = (boundedPage - 1) * boundedLimit;
        const [items, total] = await Promise.all([
            repositories.outbox.listInScope(db, { tenantId, organizationId, filters, limit: boundedLimit, offset }),
            repositories.outbox.countInScope(db, { tenantId, organizationId, filters }),
        ]);
        return { items: items.map(present), pagination: { page: boundedPage, limit: boundedLimit, total, total_pages: Math.max(1, Math.ceil(total / boundedLimit)) } };
    };

    /**
     * PUBLISH_FAILED -> PENDING. Validates the underlying message is still
     * in a state where retrying makes sense (spec review: "current
     * message-state validation... no reset for CANCELLED/final messages")
     * BEFORE touching the outbox row -- a message that was cancelled, or
     * that somehow already reached a terminal state through another path,
     * must never have its outbox row resurrected.
     */
    const retry = async ({ id, tenantId, organizationId }) => {
        const outboxRow = await repositories.outbox.findByIdInScope(db, { id, tenantId, organizationId });
        if (!outboxRow) throw AppError.notFound("Outbox entry not found");
        if (outboxRow.status !== "PUBLISH_FAILED") {
            throw AppError.conflict(`Outbox entry is ${outboxRow.status}, not PUBLISH_FAILED -- nothing to retry`);
        }

        const message = await repositories.emails.findByIdInScope(db, { id: outboxRow.email_id, tenantId, organizationId });
        if (!message || !RETRYABLE_MESSAGE_STATUSES.includes(message.status)) {
            throw AppError.conflict(`The underlying message is ${message ? message.status : "missing"} -- retrying this outbox entry would not be safe`);
        }

        const retried = await repositories.outbox.retryPublishFailedInScope(db, { id, tenantId, organizationId });
        if (!retried) {
            // Lost a race (e.g. another operator/process already retried or
            // it moved on) -- report as a conflict, never silently succeed
            // on a no-op.
            throw AppError.conflict("Outbox entry is no longer PUBLISH_FAILED -- it may have already been retried");
        }

        logger.info("outbox.publish_retry", { outboxId: id, emailId: outboxRow.email_id, tenantId, organizationId });
        return present(retried);
    };

    return { getById, list, retry };
};

module.exports = { createOutboxAdminService };
