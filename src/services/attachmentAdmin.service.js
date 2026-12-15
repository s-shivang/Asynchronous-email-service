// Phase 14 (attachments, spec 1.4: "make attachment deletion/storage
// retention aware of outstanding emails"). The document/storage service
// queries this BEFORE deleting an object to find out whether any email
// still references it and, if so, whether it's safe to delete yet. This is
// deliberately NOT scoped by the calling admin's tenant/org headers -- a
// storage_object_id is meaningful only within the storage service's own
// namespace, and the answer (which emails/tenants reference it) is the
// entire point of the query.
const { createRepositories } = require("../repositories");

const DEFAULT_STORAGE_PROVIDER = "internal-documents";

const createAttachmentAdminService = ({ db, repositories = createRepositories() }) => {
    const getRetentionStatus = async ({ storageObjectId, storageProvider = DEFAULT_STORAGE_PROVIDER }) => {
        const references = await repositories.attachments.findReferencingEmailsByStorageObject(db, { storageProvider, storageObjectId });
        return {
            storage_provider: storageProvider,
            storage_object_id: storageObjectId,
            referenced: references.length > 0,
            active: references.some((r) => r.active),
            references: references.map((r) => ({ email_id: r.emailId, tenant_id: r.tenantId, organization_id: r.organizationId, status: r.status, active: r.active })),
        };
    };

    return { getRetentionStatus };
};

module.exports = { createAttachmentAdminService };
