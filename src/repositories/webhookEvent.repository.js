// email_webhook_events access. Scope (tenant_id/organization_id) is ALWAYS
// derived from provider_config_id at insert time (spec §53) -- every read
// here still filters by tenant/org like every other admin-facing table in
// this service, since by the time a caller is asking to LIST/GET these rows
// they are a normal tenant-scoped internal caller, not the public webhook
// ingress (that path uses insertReceived + the unscoped provider-config
// lookup, never this file's scoped reads).

const COLUMNS = `
    id, provider_code, provider_config_id, tenant_id, organization_id,
    external_event_id, fingerprint, external_message_id, event_type, normalized_type, bounce_classification,
    recipient_email, email_id, recipient_id, occurred_at, received_at, verified,
    processing_status, processed_at, processing_attempts, next_attempt_at, failure_reason,
    payload, headers_safe, actor_type, created_at, updated_at`;

/**
 * Durable persistence BEFORE any processing (spec §9). `ON CONFLICT DO
 * NOTHING` on (provider_config_id, fingerprint) is the idempotency
 * enforcement (spec §11-12) -- a duplicate webhook delivery inserts nothing
 * and this returns the ALREADY-STORED row instead, so the caller can
 * acknowledge success without reprocessing.
 */
const insertReceived = async (db, event) => {
    const inserted = await db.query(
        `INSERT INTO email_webhook_events (
            provider_code, provider_config_id, tenant_id, organization_id,
            external_event_id, fingerprint, external_message_id, event_type, normalized_type, bounce_classification,
            recipient_email, occurred_at, verified, payload, headers_safe, actor_type
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16)
        ON CONFLICT (provider_config_id, fingerprint) DO NOTHING
        RETURNING ${COLUMNS}`,
        [
            event.providerCode,
            event.providerConfigId,
            event.tenantId,
            event.organizationId,
            event.externalEventId ?? null,
            event.fingerprint,
            event.externalMessageId ?? null,
            event.eventType,
            event.normalizedType,
            event.bounceClassification ?? null,
            event.recipientEmail ?? null,
            event.occurredAt ?? null,
            event.verified,
            JSON.stringify(event.payload ?? {}),
            JSON.stringify(event.headersSafe ?? {}),
            event.actorType || "WEBHOOK",
        ]
    );
    if (inserted.rows[0]) return { row: inserted.rows[0], duplicate: false };

    const existing = await db.query(`SELECT ${COLUMNS} FROM email_webhook_events WHERE provider_config_id = $1 AND fingerprint = $2`, [event.providerConfigId, event.fingerprint]);
    return { row: existing.rows[0], duplicate: true };
};

/** Claims a batch of events ready for processing (RECEIVED, or FAILED whose next_attempt_at has arrived), FOR UPDATE SKIP LOCKED -- same pattern as outboxPublisher.service.js/reconciliation.service.js. */
const claimBatchForProcessing = async (db, { limit }) => {
    const result = await db.query(
        `UPDATE email_webhook_events
         SET processing_status = 'PROCESSING'
         WHERE id IN (
             SELECT id FROM email_webhook_events
             WHERE processing_status = 'RECEIVED'
                OR (processing_status = 'FAILED' AND next_attempt_at IS NOT NULL AND next_attempt_at <= now())
             ORDER BY received_at ASC
             LIMIT $1
             FOR UPDATE SKIP LOCKED
         )
         RETURNING ${COLUMNS}`,
        [limit]
    );
    return result.rows;
};

const markProcessed = async (db, { id, emailId, recipientId }) => {
    const result = await db.query(
        `UPDATE email_webhook_events
         SET processing_status = 'PROCESSED', processed_at = now(), email_id = COALESCE($2, email_id), recipient_id = COALESCE($3, recipient_id), failure_reason = NULL
         WHERE id = $1 AND processing_status = 'PROCESSING'
         RETURNING ${COLUMNS}`,
        [id, emailId ?? null, recipientId ?? null]
    );
    return result.rows[0] || null;
};

const markUnmatched = async (db, { id }) => {
    const result = await db.query(
        `UPDATE email_webhook_events SET processing_status = 'UNMATCHED', processed_at = now(), failure_reason = 'no matching local message/recipient found' WHERE id = $1 AND processing_status = 'PROCESSING' RETURNING ${COLUMNS}`,
        [id]
    );
    return result.rows[0] || null;
};

/** Transient failure: bounded backoff retry (spec §33). Exceeding maxAttempts leaves it FAILED with next_attempt_at NULL (no further automatic retry -- reprocess is manual from there, spec §34). */
const markFailed = async (db, { id, failureReason, nextAttemptAt }) => {
    const result = await db.query(
        `UPDATE email_webhook_events
         SET processing_status = 'FAILED', processing_attempts = processing_attempts + 1, failure_reason = $2, next_attempt_at = $3
         WHERE id = $1 AND processing_status = 'PROCESSING'
         RETURNING ${COLUMNS}`,
        [id, failureReason ? String(failureReason).slice(0, 2000) : null, nextAttemptAt]
    );
    return result.rows[0] || null;
};

/** Manual reprocess (spec §34): resets a PROCESSED/FAILED/UNMATCHED row back to RECEIVED so the next processor tick picks it up again -- idempotent by construction (webhookProcessor.service.js re-derives everything from the stored payload, never from mutable external state). */
const resetForReprocessInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_webhook_events
         SET processing_status = 'RECEIVED', processed_at = NULL, failure_reason = NULL, next_attempt_at = NULL
         WHERE id = $1 AND tenant_id = $2 AND organization_id = $3 AND processing_status IN ('PROCESSED', 'FAILED', 'UNMATCHED')
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId]
    );
    return result.rows[0] || null;
};

const findByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_webhook_events WHERE id = $1 AND tenant_id = $2 AND organization_id = $3`, [id, tenantId, organizationId]);
    return result.rows[0] || null;
};

const buildListWhere = ({ tenantId, organizationId, filters = {} }) => {
    const clauses = ["tenant_id = $1", "organization_id = $2"];
    const params = [tenantId, organizationId];
    const push = (clause, value) => {
        params.push(value);
        clauses.push(clause.replace("$$", `$${params.length}`));
    };
    if (filters.providerCode) push("provider_code = $$", filters.providerCode);
    if (filters.normalizedType) push("normalized_type = $$", filters.normalizedType);
    if (filters.processingStatus) push("processing_status = $$", filters.processingStatus);
    if (filters.emailId) push("email_id = $$", filters.emailId);
    if (filters.recipientEmail) push("recipient_email = $$", filters.recipientEmail);
    if (filters.receivedFrom) push("received_at >= $$", filters.receivedFrom);
    if (filters.receivedTo) push("received_at <= $$", filters.receivedTo);
    return { where: clauses.join(" AND "), params };
};

const listInScope = async (db, { tenantId, organizationId, filters, limit, offset }) => {
    const { where, params } = buildListWhere({ tenantId, organizationId, filters });
    const result = await db.query(`SELECT ${COLUMNS} FROM email_webhook_events WHERE ${where} ORDER BY received_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
    return result.rows;
};

const countInScope = async (db, { tenantId, organizationId, filters }) => {
    const { where, params } = buildListWhere({ tenantId, organizationId, filters });
    const result = await db.query(`SELECT count(*)::int AS n FROM email_webhook_events WHERE ${where}`, params);
    return result.rows[0].n;
};

module.exports = {
    insertReceived,
    claimBatchForProcessing,
    markProcessed,
    markUnmatched,
    markFailed,
    resetForReprocessInScope,
    findByIdInScope,
    listInScope,
    countInScope,
};
