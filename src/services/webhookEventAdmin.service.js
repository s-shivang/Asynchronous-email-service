// Admin visibility + manual reprocess for stored webhook events (spec
// §34-36). Deliberately thin: business rules for what a webhook event MEANS
// live in webhookProcessor.service.js; this service only lists/reads/resets.
const { AppError } = require("../errors/AppError");
const { createRepositories } = require("../repositories");

// payload/headers_safe are already redacted at ingestion time
// (webhookIngestion.service.js's SAFE_HEADER_ALLOWLIST and the adapter's
// normalizeWebhookEvent -> safePayload), so no further redaction happens
// here -- this projection just picks a stable public field order.
const present = (row) => ({
    id: row.id,
    provider_code: row.provider_code,
    provider_config_id: row.provider_config_id,
    external_event_id: row.external_event_id,
    external_message_id: row.external_message_id,
    event_type: row.event_type,
    normalized_type: row.normalized_type,
    bounce_classification: row.bounce_classification,
    recipient_email: row.recipient_email,
    email_id: row.email_id,
    recipient_id: row.recipient_id,
    occurred_at: row.occurred_at,
    received_at: row.received_at,
    verified: row.verified,
    processing_status: row.processing_status,
    processed_at: row.processed_at,
    processing_attempts: row.processing_attempts,
    next_attempt_at: row.next_attempt_at,
    failure_reason: row.failure_reason,
    payload: row.payload,
    headers_safe: row.headers_safe,
    actor_type: row.actor_type,
    created_at: row.created_at,
    updated_at: row.updated_at,
});

/**
 * @param {{ env: { EMAIL_ADMIN_LIST_DEFAULT_LIMIT: number, EMAIL_ADMIN_LIST_MAX_LIMIT: number }, logger: object, db: object, repositories?: object }} deps
 */
const createWebhookEventAdminService = ({ env, logger, db, repositories = createRepositories() }) => {
    const defaultLimit = env.EMAIL_ADMIN_LIST_DEFAULT_LIMIT;
    const maxLimit = env.EMAIL_ADMIN_LIST_MAX_LIMIT;
    const getById = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.webhookEvents.findByIdInScope(db, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Webhook event not found");
        return present(row);
    };

    const list = async ({ tenantId, organizationId, filters, page = 1, limit = defaultLimit }) => {
        const boundedLimit = Math.min(Math.max(1, limit), maxLimit);
        const boundedPage = Math.max(1, page);
        const offset = (boundedPage - 1) * boundedLimit;
        const [items, total] = await Promise.all([
            repositories.webhookEvents.listInScope(db, { tenantId, organizationId, filters, limit: boundedLimit, offset }),
            repositories.webhookEvents.countInScope(db, { tenantId, organizationId, filters }),
        ]);
        return { items: items.map(present), pagination: { page: boundedPage, limit: boundedLimit, total, total_pages: Math.max(1, Math.ceil(total / boundedLimit)) } };
    };

    /** Manual reprocess (spec §34): only PROCESSED/FAILED/UNMATCHED rows can be reset -- a currently-RECEIVED/PROCESSING row is already going to be picked up, resetting it would just race the processor. */
    const reprocess = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.webhookEvents.resetForReprocessInScope(db, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Webhook event not found or not in a reprocessable state");
        logger.info("webhook_event.reprocess_requested", { webhookEventId: id, tenantId, organizationId });
        return present(row);
    };

    return { getById, list, reprocess };
};

module.exports = { createWebhookEventAdminService };
