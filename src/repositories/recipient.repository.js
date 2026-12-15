const COLUMNS = `
    id, email_id, tenant_id, organization_id, recipient_type, email_address, normalized_email, display_name,
    status, provider_recipient_id, accepted_at, failed_at,
    error_code, error_message, metadata, created_at, updated_at`;

/**
 * Multi-row insert of the (already deduplicated) recipient set. The
 * UNIQUE (email_id, normalized_email) constraint is the last line of
 * defence against duplicate rows.
 */
const insertMany = async (db, { emailId, tenantId, organizationId, recipients }) => {
    if (!recipients.length) return [];
    const values = [];
    const params = [];
    recipients.forEach((recipient, index) => {
        const base = index * 7;
        values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`);
        params.push(
            emailId,
            tenantId,
            organizationId,
            recipient.type,
            recipient.email,
            recipient.normalized,
            recipient.name
        );
    });
    const result = await db.query(
        `INSERT INTO email_recipients (email_id, tenant_id, organization_id, recipient_type, email_address, normalized_email, display_name)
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

module.exports = {
    insertMany,
    listByEmailInScope,
    markCancelledByEmailInScope,
    markAcceptedByEmailInScope,
    markAcceptedByAddressesInScope,
    markFailedByAddressesInScope,
};
