const COLUMNS = `
    id, email_id, tenant_id, organization_id, recipient_type, email_address, normalized_email, display_name,
    status, provider_recipient_id, accepted_at, delivered_at, bounced_at, complained_at, failed_at,
    suppressed_reason, error_code, error_message, metadata, last_webhook_event_at, created_at, updated_at`;

/**
 * Multi-row insert of the (already deduplicated) recipient set. The
 * UNIQUE (email_id, normalized_email) constraint is the last line of
 * defence against duplicate rows.
 *
 * Phase 10 (spec §19-21): a recipient already suppressed at acceptance time
 * is inserted directly as `status: 'SUPPRESSED'` rather than the default
 * 'PENDING' -- this is what keeps it out of every later `WHERE status =
 * 'PENDING'` transition AND out of the recipient list emailWorker.service.js
 * hands to the provider executor (which filters on status itself), so a
 * suppressed address never reaches the provider (spec §20) while still
 * getting its own honest, visible row (per-recipient truth, spec §29).
 */
const insertMany = async (db, { emailId, tenantId, organizationId, recipients }) => {
    if (!recipients.length) return [];
    const values = [];
    const params = [];
    recipients.forEach((recipient, index) => {
        const base = index * 9;
        values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9})`);
        params.push(
            emailId,
            tenantId,
            organizationId,
            recipient.type,
            recipient.email,
            recipient.normalized,
            recipient.name,
            recipient.suppressed ? "SUPPRESSED" : "PENDING",
            recipient.suppressed ? recipient.suppressionReason || "SUPPRESSED" : null
        );
    });
    const result = await db.query(
        `INSERT INTO email_recipients (email_id, tenant_id, organization_id, recipient_type, email_address, normalized_email, display_name, status, suppressed_reason)
         VALUES ${values.join(", ")}
         RETURNING ${COLUMNS}`,
        params
    );
    return result.rows;
};

const listByEmailInScope = async (db, { emailId, tenantId, organizationId }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_recipients
         WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3
         ORDER BY CASE recipient_type WHEN 'TO' THEN 0 WHEN 'CC' THEN 1 ELSE 2 END, id`,
        [emailId, tenantId, organizationId]
    );
    return result.rows;
};

const markCancelledByEmailInScope = async (db, { emailId, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_recipients SET status = 'CANCELLED'
         WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'PENDING'
         RETURNING id`,
        [emailId, tenantId, organizationId]
    );
    return result.rowCount;
};

// Phase 3: the test executor reports one outcome for the whole send (no
// per-recipient provider responses yet -- that level of granularity arrives
// with the real provider adapters in Phase 4/10), so a successful attempt
// advances every still-PENDING recipient of the message together.
const markAcceptedByEmailInScope = async (db, { emailId, tenantId, organizationId }) => {
    const result = await db.query(
        `UPDATE email_recipients SET status = 'ACCEPTED', accepted_at = now()
         WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'PENDING'
         RETURNING id`,
        [emailId, tenantId, organizationId]
    );
    return result.rowCount;
};

// Phase 4: per-recipient truth for a real SMTP result, used instead of
// markAcceptedByEmailInScope whenever the provider distinguishes accepted
// vs. rejected recipients (spec §31 "partial SMTP acceptance") -- normal
// full-success sends still end up with every recipient ACCEPTED, but a
// partially-rejected send now records that honestly per recipient rather
// than blanket-marking rejected addresses as accepted.
const markAcceptedByAddressesInScope = async (db, { emailId, tenantId, organizationId, normalizedEmails }) => {
    if (!normalizedEmails.length) return 0;
    const result = await db.query(
        `UPDATE email_recipients SET status = 'ACCEPTED', accepted_at = now()
         WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'PENDING' AND normalized_email = ANY($4::text[])
         RETURNING id`,
        [emailId, tenantId, organizationId, normalizedEmails]
    );
    return result.rowCount;
};

const markFailedByAddressesInScope = async (db, { emailId, tenantId, organizationId, normalizedEmails, errorMessage }) => {
    if (!normalizedEmails.length) return 0;
    const result = await db.query(
        `UPDATE email_recipients SET status = 'FAILED', failed_at = now(), error_message = $5
         WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND status = 'PENDING' AND normalized_email = ANY($4::text[])
         RETURNING id`,
        [emailId, tenantId, organizationId, normalizedEmails, errorMessage ?? null]
    );
    return result.rowCount;
};

// ---------------------------------------------------------------------------
// Phase 10: matching a webhook event to the exact recipient row it concerns
// (spec §23 -- never guess), and applying the state-machine's decision
// (webhooks/deliveryStateMachine.js) under a row lock so two events for the
// same recipient can never race each other.
const findByEmailAndAddressInScope = async (db, { emailId, tenantId, organizationId, normalizedEmail }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_recipients WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND normalized_email = $4`, [emailId, tenantId, organizationId, normalizedEmail]);
    return result.rows[0] || null;
};

const lockByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_recipients WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 FOR UPDATE`, [id, tenantId, organizationId]);
    return result.rows[0] || null;
};

/**
 * Applies (or idempotently re-applies) a delivery-feedback transition. The
 * caller has already run deliveryStateMachine#evaluateRecipientTransition
 * and only calls this when `apply: true` -- `timestampField` is one of
 * `delivered_at|bounced_at|complained_at`, whitelisted by the caller (never
 * interpolated from anything a webhook payload supplied) since it names a
 * real column.
 */
const applyDeliveryFeedbackInScope = async (db, { id, tenantId, organizationId, nextStatus, timestampField, lastWebhookEventAt }) => {
    const result = await db.query(
        `UPDATE email_recipients
         SET status = $4, ${timestampField} = now(), last_webhook_event_at = $5
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, nextStatus, lastWebhookEventAt]
    );
    return result.rows[0] || null;
};

/** A stale/rejected event still advances the precedence reference if its own occurred_at is newer (see deliveryStateMachine.js's docstring) -- status itself is left untouched. */
const bumpLastWebhookEventAtInScope = async (db, { id, tenantId, organizationId, occurredAt }) => {
    const result = await db.query(
        `UPDATE email_recipients
         SET last_webhook_event_at = $4
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3 AND (last_webhook_event_at IS NULL OR last_webhook_event_at < $4)
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, occurredAt]
    );
    return result.rows[0] || null;
};

const listStatusesByEmailInScope = async (db, { emailId, tenantId, organizationId }) => {
    const result = await db.query(`SELECT status FROM email_recipients WHERE email_id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3`, [emailId, tenantId, organizationId]);
    return result.rows.map((r) => r.status);
};

module.exports = {
    insertMany,
    listByEmailInScope,
    markCancelledByEmailInScope,
    markAcceptedByEmailInScope,
    markAcceptedByAddressesInScope,
    markFailedByAddressesInScope,
    findByEmailAndAddressInScope,
    lockByIdInScope,
    applyDeliveryFeedbackInScope,
    bumpLastWebhookEventAtInScope,
    listStatusesByEmailInScope,
};
