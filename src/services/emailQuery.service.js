const { AppError } = require("../errors/AppError");
const { createRepositories } = require("../repositories");

const iso = (value) => (value instanceof Date ? value.toISOString() : value ?? null);

const presentRecipient = (row) => ({
    id: row.id,
    type: row.recipient_type,
    email: row.email_address,
    normalizedEmail: row.normalized_email,
    name: row.display_name,
    status: row.status,
    providerRecipientId: row.provider_recipient_id,
    acceptedAt: iso(row.accepted_at),
    deliveredAt: iso(row.delivered_at),
    bouncedAt: iso(row.bounced_at),
    failedAt: iso(row.failed_at),
    errorCode: row.error_code,
});

const presentTransition = (row) => ({
    fromStatus: row.from_status,
    toStatus: row.to_status,
    reason: row.reason,
    actorType: row.actor_type,
    userId: row.user_id,
    requestId: row.request_id,
    at: iso(row.created_at),
});

const presentAttachment = (row) => ({
    id: row.id,
    storageProvider: row.storage_provider,
    storageObjectId: row.storage_object_id,
    originalFilename: row.original_filename,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    checksumSha256: row.checksum_sha256,
    disposition: row.disposition,
    contentId: row.content_id,
    createdAt: iso(row.created_at),
});

const presentOutbox = (row) => ({
    id: row.id,
    queueName: row.queue_name,
    jobId: row.job_id,
    status: row.status,
    availableAt: iso(row.available_at),
    publishedAt: iso(row.published_at),
    cancelledAt: iso(row.cancelled_at),
    attemptCount: row.attempt_count,
});

const presentAttempt = (row) => ({
    id: row.id,
    attemptNo: row.attempt_no,
    provider: row.provider,
    providerConfigId: row.provider_config_id,
    result: row.result,
    errorClass: row.error_class,
    errorCode: row.error_code,
    retryable: row.retryable,
    startedAt: iso(row.started_at),
    completedAt: iso(row.completed_at),
    nextRetryAt: iso(row.next_retry_at),
    // Already bounded/sanitized at write time (deliveryAttempt.service.js's
    // sanitizeReference) -- never a raw SMTP transcript, never a credential.
    providerResponseReference: row.provider_response_reference,
});

/** Full audit trail for the delivery-admin API (spec §15/§23) -- more fields than the message-detail's embedded view. */
const presentDlqEntry = (row) => ({
    id: row.id,
    emailId: row.email_id,
    sourceQueue: row.source_queue,
    terminalReason: row.terminal_reason,
    errorClass: row.error_class,
    errorCode: row.error_code,
    attemptCount: row.attempt_count,
    status: row.status,
    redriveCount: row.redrive_count,
    lastRedrivenAt: iso(row.last_redriven_at),
    redrivenByUserId: row.redriven_by_user_id,
    resolvedAt: iso(row.resolved_at),
    resolvedByUserId: row.resolved_by_user_id,
    resolutionNote: row.resolution_note,
    actorType: row.actor_type,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
});

/** Durable, secret-free view of a message. Rendered/raw bodies and template data are not exposed here. */
const presentEmail = (row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    organizationId: row.organization_id,
    userId: row.user_id,
    actorType: row.actor_type,
    softwareId: row.software_id,
    caller: row.caller,
    eventCode: row.event_code,
    templateCode: row.template_code,
    templateVersionId: row.template_version_id,
    providerConfigId: row.provider_config_id,
    senderIdentityId: row.sender_identity_id,
    classification: row.classification,
    priority: row.priority,
    queueName: row.queue_name,
    contentMode: row.content_mode,
    subject: row.subject,
    replyTo: row.reply_to,
    status: row.status,
    attemptCount: row.attempt_count,
    nextRetryAt: iso(row.next_retry_at),
    idempotencyKey: row.idempotency_key,
    requestId: row.request_id,
    provider: row.provider,
    providerMessageId: row.provider_message_id,
    acceptedAt: iso(row.accepted_at),
    providerSubmittedAt: iso(row.provider_submitted_at),
    providerAcceptedAt: iso(row.provider_accepted_at),
    deliveredAt: iso(row.delivered_at),
    failedAt: iso(row.failed_at),
    cancelledAt: iso(row.cancelled_at),
    lastErrorCode: row.last_error_code,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
});

/**
 * Minimized operational row for the list endpoint (spec §7/§27) -- never
 * subject/html/text/template_data, and no encrypted/secret column is ever
 * selected by the repository's listInScope query in the first place.
 */
const presentListRow = (row) => ({
    id: row.id,
    status: row.status,
    priority: row.priority,
    eventCode: row.event_code,
    templateCode: row.template_code,
    contentMode: row.content_mode,
    providerConfigId: row.provider_config_id,
    senderIdentityId: row.sender_identity_id,
    provider: row.provider,
    providerMessageId: row.provider_message_id,
    recipientCount: row.recipient_count,
    acceptedCount: row.accepted_count,
    failedCount: row.failed_count,
    attemptCount: row.attempt_count,
    requestId: row.request_id,
    idempotencyKey: row.idempotency_key,
    createdAt: iso(row.created_at),
    acceptedAt: iso(row.accepted_at),
    cancelledAt: iso(row.cancelled_at),
    failedAt: iso(row.failed_at),
});

const createEmailQueryService = ({ db, env, repositories = createRepositories() }) => {
    const defaultLimit = env?.EMAIL_ADMIN_LIST_DEFAULT_LIMIT ?? 50;
    const maxLimit = env?.EMAIL_ADMIN_LIST_MAX_LIMIT ?? 200;

    /**
     * Paginated, filtered, tenant/org-scoped message history (spec §5-7).
     * `limit` is always clamped to [1, maxLimit] -- an unbounded/huge page
     * size is never possible even if a caller (or a bug upstream) asks for
     * one.
     */
    const listInScope = async ({ tenantId, organizationId, filters, page = 1, limit = defaultLimit }) => {
        const boundedLimit = Math.min(Math.max(1, limit), maxLimit);
        const boundedPage = Math.max(1, page);
        const offset = (boundedPage - 1) * boundedLimit;

        const [rows, total] = await Promise.all([
            repositories.emails.listInScope(db, { tenantId, organizationId, filters, limit: boundedLimit, offset }),
            repositories.emails.countInScope(db, { tenantId, organizationId, filters }),
        ]);

        return {
            items: rows.map(presentListRow),
            // snake_case here (unlike the camelCase presenter objects above)
            // to match spec §6's envelope exactly and the top-level
            // response-field convention this API already uses elsewhere
            // (e.g. accept()'s { email_id, status }).
            pagination: {
                page: boundedPage,
                limit: boundedLimit,
                total,
                total_pages: Math.max(1, Math.ceil(total / boundedLimit)),
            },
        };
    };

    /** Confirms the email exists in scope before returning its sub-resources -- a message owned by another tenant/org is a 404, not an empty list. */
    const assertEmailInScope = async ({ id, tenantId, organizationId }) => {
        const message = await repositories.emails.findByIdInScope(db, { id, tenantId, organizationId });
        if (!message) throw AppError.notFound("Email not found");
        return message;
    };

    const getAttemptsInScope = async ({ id, tenantId, organizationId }) => {
        await assertEmailInScope({ id, tenantId, organizationId });
        const attempts = await repositories.deliveryAttempts.listByEmailInScope(db, { emailId: id, tenantId, organizationId });
        return attempts.map(presentAttempt);
    };

    const getTransitionsInScope = async ({ id, tenantId, organizationId }) => {
        await assertEmailInScope({ id, tenantId, organizationId });
        const transitions = await repositories.statusTransitions.listByEmailInScope(db, { emailId: id, tenantId, organizationId });
        return transitions.map(presentTransition);
    };

    // Operational summary only (spec §26) -- not an analytics warehouse.
    // Every status the frozen taxonomy (docs/architecture.md §5) defines is
    // always present in the result, defaulted to 0, so a caller never has to
    // guess whether an absent key means "zero" or "not implemented yet".
    const SUMMARY_STATUSES = Object.freeze([
        "QUEUED",
        "PROCESSING",
        "RETRY_WAIT",
        "ACCEPTED",
        "DELIVERED",
        "PARTIALLY_DELIVERED",
        "BOUNCED",
        "COMPLAINED",
        "FAILED_TERMINAL",
        "CANCELLED",
        "SUPPRESSED",
        "DELIVERY_UNKNOWN",
    ]);

    const getSummaryInScope = async ({ tenantId, organizationId, createdFrom, createdTo }) => {
        const [statusRows, openDlqCount] = await Promise.all([
            repositories.emails.countByStatusInScope(db, { tenantId, organizationId, createdFrom, createdTo }),
            repositories.dlq.countInScope(db, { tenantId, organizationId, filters: { status: "OPEN", createdFrom, createdTo } }),
        ]);

        const counts = Object.fromEntries(SUMMARY_STATUSES.map((status) => [status, 0]));
        for (const row of statusRows) counts[row.status] = row.n;

        return {
            queued: counts.QUEUED,
            processing: counts.PROCESSING,
            retry_wait: counts.RETRY_WAIT,
            accepted: counts.ACCEPTED,
            delivered: counts.DELIVERED,
            partially_delivered: counts.PARTIALLY_DELIVERED,
            bounced: counts.BOUNCED,
            complained: counts.COMPLAINED,
            failed_terminal: counts.FAILED_TERMINAL,
            cancelled: counts.CANCELLED,
            suppressed: counts.SUPPRESSED,
            delivery_unknown: counts.DELIVERY_UNKNOWN,
            open_dlq: openDlqCount,
        };
    };
    /**
     * Scoped read: id + tenant + organization in SQL. A message owned by
     * another tenant/org is indistinguishable from a nonexistent one.
     */
    const getInScope = async ({ id, tenantId, organizationId }) => {
        const message = await repositories.emails.findByIdInScope(db, { id, tenantId, organizationId });
        if (!message) throw AppError.notFound("Email not found");
        const [recipients, transitions, outbox, attempts, dlqEntries, attachments] = await Promise.all([
            repositories.recipients.listByEmailInScope(db, { emailId: id, tenantId, organizationId }),
            repositories.statusTransitions.listByEmailInScope(db, { emailId: id, tenantId, organizationId }),
            repositories.outbox.listByEmailInScope(db, { emailId: id, tenantId, organizationId }),
            repositories.deliveryAttempts.listByEmailInScope(db, { emailId: id, tenantId, organizationId }),
            repositories.dlq.findByEmailInScope(db, { emailId: id, tenantId, organizationId }),
            repositories.attachments.listByEmailInScope(db, { emailId: id, tenantId, organizationId }),
        ]);
        return {
            email: presentEmail(message),
            recipients: recipients.map(presentRecipient),
            transitions: transitions.map(presentTransition),
            outbox: outbox.map(presentOutbox),
            attempts: attempts.map(presentAttempt),
            dlq: dlqEntries.map(presentDlqEntry),
            attachments: attachments.map(presentAttachment),
        };
    };

    return { getInScope, listInScope, getAttemptsInScope, getTransitionsInScope, getSummaryInScope };
};

module.exports = { createEmailQueryService, presentEmail, presentRecipient, presentTransition, presentOutbox, presentAttempt, presentDlqEntry, presentListRow };
