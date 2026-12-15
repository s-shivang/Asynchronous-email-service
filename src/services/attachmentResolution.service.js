// Phase 14 (attachments, Workstream 1). Resolves the CLIENT-supplied
// { storage_object_id, disposition, content_id? } list into fully-verified,
// persistable attachment snapshots -- called from emailAcceptance.service.js
// BEFORE the idempotency reservation (same tier as template resolution and
// suppression: a request that fails here must reserve nothing and reach
// email_outbox for nothing).
//
// Order of checks (spec 1.2), each one a hard stop against a client-supplied
// value that is NEVER trusted as authoritative:
//   resolve storage object -> prove tenant/org ownership -> verify allowed
//   type -> verify individual size -> verify total size -> snapshot
//   metadata/checksum (sanitizing the filename on the way).
const { AppError } = require("../errors/AppError");
const { sanitizeFilename } = require("../utils/filenameSanitizer");
const { DocumentStorageNotConfiguredError } = require("../storage/disabledDocumentStorage");

/**
 * @param {{ env: object, logger: object, documentStorage: object }} deps
 */
const createAttachmentResolutionService = ({ env, logger, documentStorage }) => {
    const allowedContentTypes = new Set(
        env.EMAIL_ATTACHMENT_ALLOWED_CONTENT_TYPES.split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
    );

    /**
     * @param {{ scope: object, attachments: Array<{storage_object_id: string, disposition: 'ATTACHMENT'|'INLINE', content_id?: string}> }} params
     * @returns {Promise<Array<object>>} rows shaped for repositories.attachments.insertMany
     */
    const resolveAttachments = async ({ scope, attachments }) => {
        if (!attachments || !attachments.length) return [];

        // Schema-level `max()` already bounds this (validators/emailRequest.js),
        // but this service has no other guarantee its caller went through
        // that schema -- defense in depth, never trust a single enforcement point.
        if (attachments.length > env.EMAIL_MAX_ATTACHMENTS) {
            throw AppError.unprocessable(`at most ${env.EMAIL_MAX_ATTACHMENTS} attachments are permitted per message`, [{ path: "attachments", message: "too many attachments" }]);
        }

        const resolved = [];
        let totalBytes = 0;

        for (let index = 0; index < attachments.length; index += 1) {
            const input = attachments[index];
            const path = `attachments.${index}`;

            let object;
            try {
                object = await documentStorage.resolve({ storageObjectId: input.storage_object_id, tenantId: scope.tenantId, organizationId: scope.organizationId });
            } catch (error) {
                if (error instanceof DocumentStorageNotConfiguredError) {
                    throw AppError.unprocessable("Attachments are not available in this deployment", [{ path, message: "attachments are not configured" }]);
                }
                logger.error("attachment_resolution.storage_error", { storageObjectId: input.storage_object_id, tenantId: scope.tenantId, organizationId: scope.organizationId, error: { message: error.message } });
                throw AppError.unprocessable("Could not resolve one or more attachments", [{ path, message: "storage lookup failed" }]);
            }

            if (!object) {
                throw AppError.unprocessable("Attachment was not found", [{ path, message: "storage object not found" }]);
            }

            // Prove tenant/org ownership -- the storage service's own answer
            // is NEVER trusted blindly, even though a well-behaved storage
            // service would already scope by the tenant/org it was queried
            // with. Cross-tenant access must never be distinguishable from
            // "not found" in any log or response the caller can see.
            if (String(object.tenantId) !== String(scope.tenantId) || String(object.organizationId) !== String(scope.organizationId)) {
                logger.warn("attachment_resolution.ownership_mismatch", { storageObjectId: input.storage_object_id, requesterTenantId: scope.tenantId, requesterOrganizationId: scope.organizationId });
                throw AppError.unprocessable("Attachment was not found", [{ path, message: "storage object not found" }]);
            }

            const contentType = String(object.contentType || "").toLowerCase();
            if (!allowedContentTypes.has(contentType)) {
                throw AppError.unprocessable(`attachment content type "${contentType || "unknown"}" is not permitted`, [{ path, message: "content type not allowed" }]);
            }

            const sizeBytes = Number(object.sizeBytes);
            if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
                throw AppError.unprocessable("Attachment size could not be verified", [{ path, message: "invalid size reported by storage" }]);
            }
            if (sizeBytes > env.EMAIL_MAX_ATTACHMENT_BYTES) {
                throw AppError.unprocessable(`attachment exceeds the maximum size of ${env.EMAIL_MAX_ATTACHMENT_BYTES} bytes`, [{ path, message: "attachment too large" }]);
            }

            totalBytes += sizeBytes;
            if (totalBytes > env.EMAIL_MAX_TOTAL_ATTACHMENT_BYTES) {
                throw AppError.unprocessable(`total attachment size exceeds ${env.EMAIL_MAX_TOTAL_ATTACHMENT_BYTES} bytes`, [{ path: "attachments", message: "total attachment size too large" }]);
            }

            resolved.push({
                storageProvider: object.storageProvider,
                storageObjectId: input.storage_object_id,
                storageKey: object.storageKey ?? null,
                originalFilename: sanitizeFilename(object.filename),
                contentType,
                sizeBytes,
                checksumSha256: object.checksumSha256 ?? null,
                disposition: input.disposition,
                contentId: input.content_id ?? null,
            });
        }

        return resolved;
    };

    return { resolveAttachments };
};

module.exports = { createAttachmentResolutionService };
