// email_attachments: immutable references/snapshots (never binaries -- see
// migration 011's doc comment). Every row is written ONCE at acceptance
// time inside the same transaction as the email itself; nothing in this
// file ever updates a row afterward.
const COLUMNS = `
    id, email_id, tenant_id, organization_id, storage_provider, storage_object_id, storage_key,
    original_filename, content_type, size_bytes, checksum_sha256, disposition, content_id, created_at`;

/**
 * @param {{ emailId, tenantId, organizationId, attachments: Array<{storageProvider, storageObjectId, storageKey, originalFilename, contentType, sizeBytes, checksumSha256, disposition, contentId}> }} params
 */
const insertMany = async (db, { emailId, tenantId, organizationId, attachments }) => {
    if (!attachments || !attachments.length) return [];
    const values = [];
    const params = [];
    attachments.forEach((attachment, index) => {
        const base = index * 12;
        values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12})`);
        params.push(
            emailId,
            tenantId,
            organizationId,
            attachment.storageProvider,
            attachment.storageObjectId,
            attachment.storageKey ?? null,
            attachment.originalFilename,
            attachment.contentType,
            attachment.sizeBytes,
            attachment.checksumSha256 ?? null,
            attachment.disposition,
            attachment.contentId ?? null
        );
    });
    const result = await db.query(
        `INSERT INTO email_attachments (
            email_id, tenant_id, organization_id, storage_provider, storage_object_id, storage_key,
            original_filename, content_type, size_bytes, checksum_sha256, disposition, content_id
        )
         VALUES ${values.join(", ")}
         RETURNING ${COLUMNS}`,
        params
    );
    return result.rows;
};

const listByEmailInScope = async (db, { emailId, tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_attachments WHERE email_id = $1 AND tenant_id = $2 AND organization_id = $3 ORDER BY id`, [emailId, tenantId, organizationId]);
    return result.rows;
};

// Statuses under which the referencing email may still need to read the
// attachment's bytes (queued for send, mid-send, or scheduled for retry).
// Everything else is terminal -- the storage/document service can safely
// delete the object once no row here is in one of these statuses.
const NON_TERMINAL_EMAIL_STATUSES = Object.freeze(["QUEUED", "PROCESSING", "RETRY_WAIT"]);

/**
 * Retention-awareness lookup (spec 1.4): every email (across ALL
 * tenants/organizations -- a storage_object_id is only ever meaningful
 * within the storage service's own namespace, not scoped by this call)
 * that still references this storage object, with enough detail for the
 * caller to decide whether deletion is currently safe.
 */
const findReferencingEmailsByStorageObject = async (db, { storageProvider, storageObjectId }) => {
    const result = await db.query(
        `SELECT ea.email_id, ea.tenant_id, ea.organization_id, em.status
         FROM email_attachments ea
         JOIN email_messages em ON em.id = ea.email_id
         WHERE ea.storage_provider = $1 AND ea.storage_object_id = $2`,
        [storageProvider, storageObjectId]
    );
    return result.rows.map((row) => ({
        emailId: row.email_id,
        tenantId: row.tenant_id,
        organizationId: row.organization_id,
        status: row.status,
        active: NON_TERMINAL_EMAIL_STATUSES.includes(row.status),
    }));
};

module.exports = { insertMany, listByEmailInScope, findReferencingEmailsByStorageObject, NON_TERMINAL_EMAIL_STATUSES };
