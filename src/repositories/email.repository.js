// email_messages access. Every method takes the pg client/pool to run on
// (`db` = a transaction client inside withTransaction, or the pool for reads)
// and every tenant-owned statement carries tenant_id + organization_id.
// BIGINT columns come back from pg as strings and are never converted.

const COLUMNS = `
    id, scope_type, tenant_id, organization_id, user_id, actor_type, software_id, caller,
    event_code, template_code, template_id, template_version_id, provider_config_id, sender_identity_id,
    classification, priority, queue_name, content_mode, subject, rendered_html, rendered_text, template_data, reply_to,
    status, attempt_count, next_retry_at, idempotency_key, request_id,
    provider, provider_message_id, submission_started_at,
    accepted_at, provider_submitted_at, provider_accepted_at, delivered_at, failed_at, cancelled_at,
    last_error_code, last_error_message, archived_at, deleted_at, metadata, created_at, updated_at`;

const CANCELLABLE_STATUSES = Object.freeze(["QUEUED", "RETRY_WAIT"]);

const insert = async (db, message) => {
    // scope_type inferred from tenant_id's nullity -- same reasoning as
    // providerConfig.repository.js#insert (never trust a separately-passed
    // flag that could drift from the actual tenantId/organizationId values).
    const scopeType = message.tenantId == null ? "PLATFORM" : "TENANT_ORG";
    const result = await db.query(
        `INSERT INTO email_messages (
            scope_type, tenant_id, organization_id, user_id, actor_type, software_id, caller,
            event_code, template_code, template_id, template_version_id, provider_config_id, sender_identity_id,
            classification, priority, queue_name, content_mode,
            subject, rendered_html, rendered_text, template_data, reply_to,
            status, idempotency_key, request_id, metadata
        ) VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            $8, $9, $10, $11, $12, $13,
            $14, $15, $16, $17,
            $18, $19, $20, $21::jsonb, $22,
            $23, $24, $25, $26::jsonb
        ) RETURNING ${COLUMNS}`,
        [
            scopeType,
            message.tenantId,
            message.organizationId,
            message.userId,
            message.actorType,
            message.softwareId,
            message.caller,
            message.eventCode,
            message.templateCode,
            message.templateId ?? null,
            message.templateVersionId ?? null,
            message.providerConfigId,
            message.senderIdentityId,
            message.classification,
            message.priority,
            message.queueName,
            message.contentMode,
            message.subject,
            message.renderedHtml,
            message.renderedText,
            message.templateData === null || message.templateData === undefined ? null : JSON.stringify(message.templateData),
            message.replyTo,
            message.status,
            message.idempotencyKey,
            message.requestId,
            JSON.stringify(message.metadata || {}),
        ]
    );
    return result.rows[0];
};

// Phase 15 (platform/system email): a PLATFORM-scoped row has tenant_id =
// organization_id = NULL by construction (never a fake tenant_id = 1 --
// see migration 012's ck_email_messages_scope). Plain `=` never matches
// NULL against NULL, so every single-row lookup/transition below compares
// with `IS NOT DISTINCT FROM` instead -- identical to `=` for the ordinary
// non-null TENANT_ORG case, and correctly matches a PLATFORM row's NULL
// scope columns. List/admin filter queries are untouched: they are only
// ever called with a real, authenticated tenant's non-null tenantId/
// organizationId, never null.
const findByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_messages
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND deleted_at IS NULL`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

/** Row lock for state changes (must run inside a transaction). */
const lockByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_messages
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND deleted_at IS NULL
         FOR UPDATE`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

const markCancelledInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_messages
         SET status = 'CANCELLED', cancelled_at = now()
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3
           AND status = ANY($4::text[])
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, CANCELLABLE_STATUSES]
    );
    return result.rows[0] || null;
};

// ---------------------------------------------------------------------------
// Phase 3: worker state guards. Every transition below is predicated on the
// email's CURRENT status so exactly one concurrent/duplicate job delivery
// can ever win a claim, and every subsequent step (attempt completion,
// retry/terminal transition) is predicated on 'PROCESSING' so a stale
// redelivery after the message has already moved on is a safe no-op.
// ---------------------------------------------------------------------------
const CLAIMABLE_STATUSES = Object.freeze(["QUEUED", "RETRY_WAIT"]);

/**
 * Claim the message for processing and atomically reserve the next attempt
 * number (email_messages.attempt_count is the single source of truth for
 * attempt numbering -- see docs/phase-3-queue-reliability.md "Attempt
 * numbering"). Returns null when another worker/process already won the
 * claim (status no longer QUEUED/RETRY_WAIT) or the message doesn't exist
 * in this scope.
 * @returns {Promise<(object & {attempt_count: number})|null>} attempt_count on the
 *   returned row IS the attempt number to use for this execution.
 */
const claimForProcessingInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_messages
         SET status = 'PROCESSING', attempt_count = attempt_count + 1
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3
           AND deleted_at IS NULL AND status = ANY($4::text[])
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, CLAIMABLE_STATUSES]
    );
    return result.rows[0] || null;
};

const markAcceptedInScope = async (db, { id, tenantId, organizationId, provider, providerMessageId }) => {
    const result = await db.query(
        `UPDATE email_messages
         SET status = 'ACCEPTED', provider_submitted_at = now(), provider_accepted_at = now(),
             provider = $4, provider_message_id = $5, last_error_code = NULL, last_error_message = NULL,
             submission_started_at = NULL
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'PROCESSING'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, provider ?? null, providerMessageId ?? null]
    );
    return result.rows[0] || null;
};

const markRetryWaitInScope = async (db, { id, tenantId, organizationId, nextRetryAt, errorCode, errorMessage }) => {
    const result = await db.query(
        `UPDATE email_messages
         SET status = 'RETRY_WAIT', next_retry_at = $4, last_error_code = $5, last_error_message = $6,
             submission_started_at = NULL
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'PROCESSING'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, nextRetryAt, errorCode ?? null, errorMessage ?? null]
    );
    return result.rows[0] || null;
};

/**
 * Phase 6: DLQ redrive's FAILED_TERMINAL -> RETRY_WAIT transition. Distinct
 * from markRetryWaitInScope, which guards on status = 'PROCESSING' (Phase
 * 3's retryableFailure(), called while the worker still holds the message
 * mid-attempt) -- a redrive starts from FAILED_TERMINAL instead, so it needs
 * its own guard rather than reusing that one with a weakened predicate.
 */
const markRedrivenToRetryWaitInScope = async (db, { id, tenantId, organizationId, nextRetryAt }) => {
    const result = await db.query(
        `UPDATE email_messages
         SET status = 'RETRY_WAIT', next_retry_at = $4, failed_at = NULL, submission_started_at = NULL
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'FAILED_TERMINAL'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, nextRetryAt]
    );
    return result.rows[0] || null;
};

const markFailedTerminalInScope = async (db, { id, tenantId, organizationId, errorCode, errorMessage }) => {
    const result = await db.query(
        `UPDATE email_messages
         SET status = 'FAILED_TERMINAL', failed_at = now(), next_retry_at = NULL,
             last_error_code = $4, last_error_message = $5, submission_started_at = NULL
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'PROCESSING'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, errorCode ?? null, errorMessage ?? null]
    );
    return result.rows[0] || null;
};

const markDeliveryUnknownInScope = async (db, { id, tenantId, organizationId, errorMessage }) => {
    const result = await db.query(
        `UPDATE email_messages
         SET status = 'DELIVERY_UNKNOWN', next_retry_at = NULL, last_error_message = $4,
             submission_started_at = NULL
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'PROCESSING'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, errorMessage ?? null]
    );
    return result.rows[0] || null;
};

/**
 * Phase 7: persist the rendered snapshot for a TEMPLATE-mode email
 * immediately before provider submission (spec §12/§41) -- guarded on
 * status = 'PROCESSING' like every other in-flight write, run from the SAME
 * `db` handle as the rest of the current claim episode. Idempotent by
 * construction: the same locked template_version_id + template_data always
 * renders identically, so re-running this on a retry is harmless.
 */
const setRenderedContentInScope = async (db, { id, tenantId, organizationId, subject, renderedHtml, renderedText }) => {
    const result = await db.query(
        `UPDATE email_messages
         SET subject = $4, rendered_html = $5, rendered_text = $6
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'PROCESSING'
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, subject, renderedHtml, renderedText]
    );
    return result.rows[0] || null;
};

/**
 * Durable "provider invocation marker" (Phase 4 spec §46/§47): set in its
 * own statement IMMEDIATELY BEFORE the SMTP call, never batched with the
 * claim transaction. Guarded on status = 'PROCESSING' AND
 * submission_started_at IS NULL so a stale/duplicate call can never
 * overwrite an earlier marker's timestamp.
 */
const markSubmissionStartedInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_messages
         SET submission_started_at = now()
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3
           AND status = 'PROCESSING' AND submission_started_at IS NULL
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

/**
 * Cross-tenant scan for reconciliation (spec §44-49): messages stuck in
 * PROCESSING since before `staleBeforeIso`, oldest first. Reconciliation is
 * a system-wide job, not a tenant-facing read, so this intentionally has no
 * tenant/organization filter -- the caller (reconciliation.service.js) acts
 * on each row using ITS OWN tenant_id/organization_id columns for every
 * subsequent scoped statement.
 */
const findStaleProcessing = async (db, { staleBeforeIso, limit }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_messages
         WHERE status = 'PROCESSING' AND updated_at < $1::timestamptz
         ORDER BY updated_at ASC
         LIMIT $2`,
        [staleBeforeIso, limit]
    );
    return result.rows;
};

/**
 * Phase 3 provider-disabled backlog (spec §49): a QUEUED message that was
 * never claimed (attempt_count = 0) while no provider was registered, whose
 * outbox row was already marked PUBLISHED (the BullMQ job was consumed by
 * the Phase 3 "no executor" skip path and removed, so no live job remains
 * to reprocess it) and has no PENDING outbox row already waiting. Cross-
 * tenant scan, same reasoning as findStaleProcessing.
 */
const findProviderDisabledBacklog = async (db, { staleBeforeIso, limit }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_messages e
         WHERE e.status = 'QUEUED' AND e.attempt_count = 0 AND e.deleted_at IS NULL
           AND e.updated_at < $1::timestamptz
           AND EXISTS (SELECT 1 FROM email_outbox o WHERE o.email_id = e.id AND o.status = 'PUBLISHED')
           AND NOT EXISTS (SELECT 1 FROM email_outbox o WHERE o.email_id = e.id AND o.status = 'PENDING')
         ORDER BY e.updated_at ASC
         LIMIT $2`,
        [staleBeforeIso, limit]
    );
    return result.rows;
};

// ---------------------------------------------------------------------------
// Phase 6: delivery administration (message list). Every filter is an
// explicit, whitelisted column check -- no dynamic/unsafe SQL is ever built
// from a caller-controlled key, and sort is hardcoded to created_at DESC, id
// DESC (spec §29: "avoid dynamic unsafe ORDER BY construction, whitelist
// sortable columns" -- the simplest way to satisfy that is to never accept a
// caller-chosen sort column at all, since spec §5 only ever asks for one).
// ---------------------------------------------------------------------------

/**
 * Builds the shared WHERE clause + params for listInScope/countInScope, so
 * the filter logic can never drift between the two.
 * @returns {{ where: string, params: unknown[] }}
 */
const buildListWhere = ({ tenantId, organizationId, filters = {} }) => {
    const clauses = ["e.tenant_id = $1", "e.organization_id = $2", "e.deleted_at IS NULL"];
    const params = [tenantId, organizationId];
    const push = (clause, value) => {
        params.push(value);
        clauses.push(clause.replace("$$", `$${params.length}`));
    };

    if (filters.status) push("e.status = $$", filters.status);
    if (filters.priority) push("e.priority = $$", filters.priority);
    if (filters.contentMode) push("e.content_mode = $$", filters.contentMode);
    if (filters.eventCode) push("e.event_code = $$", filters.eventCode);
    if (filters.templateCode) push("e.template_code = $$", filters.templateCode);
    if (filters.providerConfigId) push("e.provider_config_id = $$", filters.providerConfigId);
    if (filters.senderIdentityId) push("e.sender_identity_id = $$", filters.senderIdentityId);
    if (filters.requestId) push("e.request_id = $$", filters.requestId);
    if (filters.idempotencyKey) push("e.idempotency_key = $$", filters.idempotencyKey);
    if (filters.createdFrom) push("e.created_at >= $$", filters.createdFrom);
    if (filters.createdTo) push("e.created_at <= $$", filters.createdTo);
    if (filters.recipientNormalizedEmail) {
        params.push(filters.recipientNormalizedEmail);
        clauses.push(
            `EXISTS (SELECT 1 FROM email_recipients r WHERE r.email_id = e.id AND r.tenant_id = e.tenant_id AND r.organization_id = e.organization_id AND r.normalized_email = $${params.length})`
        );
    }

    return { where: clauses.join(" AND "), params };
};

/**
 * Paginated, filtered, tenant/org-scoped message list with per-message
 * recipient counts (spec §7). Counts are correlated subqueries rather than
 * a JOIN + GROUP BY -- simpler to keep correct alongside the free-form
 * filter set above, and bounded by the same LIMIT/OFFSET as the outer scan.
 */
const listInScope = async (db, { tenantId, organizationId, filters, limit, offset }) => {
    const { where, params } = buildListWhere({ tenantId, organizationId, filters });
    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    const result = await db.query(
        `SELECT
            e.id, e.status, e.priority, e.event_code, e.template_code, e.content_mode,
            e.provider_config_id, e.sender_identity_id, e.provider, e.provider_message_id,
            e.attempt_count, e.request_id, e.idempotency_key,
            e.created_at, e.accepted_at, e.cancelled_at, e.failed_at,
            (SELECT count(*) FROM email_recipients r WHERE r.email_id = e.id) AS recipient_count,
            (SELECT count(*) FROM email_recipients r WHERE r.email_id = e.id AND r.status = 'ACCEPTED') AS accepted_count,
            (SELECT count(*) FROM email_recipients r WHERE r.email_id = e.id AND r.status = 'FAILED') AS failed_count
         FROM email_messages e
         WHERE ${where}
         ORDER BY e.created_at DESC, e.id DESC
         LIMIT $${limitParam} OFFSET $${offsetParam}`,
        [...params, limit, offset]
    );
    return result.rows;
};

const countInScope = async (db, { tenantId, organizationId, filters }) => {
    const { where, params } = buildListWhere({ tenantId, organizationId, filters });
    const result = await db.query(`SELECT count(*)::int AS n FROM email_messages e WHERE ${where}`, params);
    return result.rows[0].n;
};

/** Grouped status counts for the delivery summary (spec §26) -- one query, bounded by an optional date range. */
const countByStatusInScope = async (db, { tenantId, organizationId, createdFrom, createdTo }) => {
    const clauses = ["tenant_id = $1", "organization_id = $2", "deleted_at IS NULL"];
    const params = [tenantId, organizationId];
    if (createdFrom) {
        params.push(createdFrom);
        clauses.push(`created_at >= $${params.length}`);
    }
    if (createdTo) {
        params.push(createdTo);
        clauses.push(`created_at <= $${params.length}`);
    }
    const result = await db.query(`SELECT status, count(*)::int AS n FROM email_messages WHERE ${clauses.join(" AND ")} GROUP BY status`, params);
    return result.rows;
};

// ---------------------------------------------------------------------------
// Phase 10: inbound delivery feedback (webhooks). A message is only eligible
// to receive asynchronous delivery feedback once it has actually reached a
// provider -- never while still QUEUED/PROCESSING/RETRY_WAIT (nothing to
// give feedback ON yet) and never once CANCELLED/FAILED_TERMINAL (a
// terminal-failure message was never accepted by a provider in the first
// place, so a "delivered"/"bounced" claim about it would be nonsensical).
const DELIVERY_FEEDBACK_ELIGIBLE_STATUSES = Object.freeze(["ACCEPTED", "DELIVERED", "PARTIALLY_DELIVERED", "BOUNCED", "COMPLAINED", "DELIVERY_UNKNOWN"]);

/** Cross-tenant lookup for the webhook processor (spec §23-24): prefer the provider's own message id over ever matching by recipient email alone. */
const findByProviderMessageIdInScope = async (db, { providerMessageId, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_messages WHERE provider_message_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND deleted_at IS NULL`,
        [providerMessageId, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

/** Row lock for the webhook processor's read-evaluate-write cycle -- reuses the same FOR UPDATE shape as lockByIdInScope, kept as its own named export for call-site clarity. */
const lockByProviderMessageIdInScope = async (db, { providerMessageId, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_messages WHERE provider_message_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND deleted_at IS NULL FOR UPDATE`,
        [providerMessageId, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

/**
 * Applies a message-level status derived from its recipients' current
 * outcomes (webhooks/deliveryStateMachine.js#deriveMessageStatus). Guarded
 * on DELIVERY_FEEDBACK_ELIGIBLE_STATUSES so a message that somehow never
 * reached a provider can never be pushed straight to DELIVERED/BOUNCED by a
 * misrouted event.
 */
const setDeliveryFeedbackStatusInScope = async (db, { id, tenantId, organizationId, status }) => {
    const result = await db.query(
        `UPDATE email_messages
         SET status = $4::varchar, delivered_at = CASE WHEN $4::varchar = 'DELIVERED' THEN now() ELSE delivered_at END
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = ANY($5::text[])
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, status, DELIVERY_FEEDBACK_ELIGIBLE_STATUSES]
    );
    return result.rows[0] || null;
};

// Phase 13 (spec §50): durable count backing EMAIL_TEST_SEND_DAILY_LIMIT --
// counts every TEST-classification message created in the trailing window
// for this (tenant, organization), regardless of its current status (a
// message someone test-sent and later cancelled still consumed a real send
// attempt against the provider config, so it still counts). Uses the
// existing ix_email_messages_scope_created index (tenant_id, organization_id,
// created_at DESC) -- no new index needed.
const countTestSendsSinceInScope = async (db, { tenantId, organizationId, since }) => {
    const result = await db.query(
        `SELECT count(*)::int AS n FROM email_messages
         WHERE tenant_id = $1 AND organization_id = $2 AND classification = 'TEST' AND created_at >= $3`,
        [tenantId, organizationId, since]
    );
    return result.rows[0].n;
};

module.exports = {
    insert,
    findByIdInScope,
    lockByIdInScope,
    findByProviderMessageIdInScope,
    lockByProviderMessageIdInScope,
    setDeliveryFeedbackStatusInScope,
    DELIVERY_FEEDBACK_ELIGIBLE_STATUSES,
    markCancelledInScope,
    CANCELLABLE_STATUSES,
    CLAIMABLE_STATUSES,
    claimForProcessingInScope,
    markAcceptedInScope,
    markRetryWaitInScope,
    markRedrivenToRetryWaitInScope,
    markFailedTerminalInScope,
    markDeliveryUnknownInScope,
    markSubmissionStartedInScope,
    setRenderedContentInScope,
    findStaleProcessing,
    findProviderDisabledBacklog,
    listInScope,
    countInScope,
    countByStatusInScope,
    countTestSendsSinceInScope,
};
