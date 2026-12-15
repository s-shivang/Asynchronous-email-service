// HTTP-backed implementation of documentStorage.interface.js, calling
// whatever internal document/storage service the platform runs. Contract
// (mirrors this service's own internal-auth convention -- Bearer token +
// explicit tenant/org headers, see middleware/internalAuth.middleware.js):
//
//   GET  {baseUrl}/internal/documents/:storageObjectId
//     Headers: Authorization: Bearer <EMAIL_DOCUMENT_STORAGE_TOKEN>,
//              X-Tenant-Id, X-Organization-Id
//     200 -> { tenant_id, organization_id, filename, content_type,
//              size_bytes, checksum_sha256, storage_key? }
//     404 -> object does not exist (or is not visible to this scope)
//
//   GET  {baseUrl}/internal/documents/:storageObjectId/content
//     Headers: same as above
//     200 -> raw bytes (streamed, never buffered whole into memory)
//
// tenant_id/organization_id in the response are the object's OWN declared
// owner -- attachmentResolution.service.js compares them against the
// requester's scope itself (spec 1.2: "prove tenant/org ownership"); this
// adapter never assumes the storage service already enforced that.
const { Readable } = require("stream");

const NOT_FOUND = Symbol("not_found");

/**
 * @param {{ env: object, logger: object, fetchImpl?: typeof fetch }} deps
 */
const createHttpDocumentStorage = ({ env, logger, fetchImpl = fetch }) => {
    const baseUrl = env.EMAIL_DOCUMENT_STORAGE_BASE_URL.replace(/\/+$/, "");
    const headers = (tenantId, organizationId) => ({
        Authorization: `Bearer ${env.EMAIL_DOCUMENT_STORAGE_TOKEN}`,
        "X-Tenant-Id": String(tenantId),
        "X-Organization-Id": String(organizationId),
    });

    const request = async (path, { tenantId, organizationId, label }) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), env.EMAIL_DOCUMENT_STORAGE_TIMEOUT_MS);
        try {
            const response = await fetchImpl(`${baseUrl}${path}`, { headers: headers(tenantId, organizationId), signal: controller.signal });
            if (response.status === 404) return NOT_FOUND;
            if (!response.ok) {
                throw new Error(`document storage ${label} returned HTTP ${response.status}`);
            }
            return response;
        } finally {
            clearTimeout(timeout);
        }
    };

    /** @returns {Promise<import("./documentStorage.interface").ResolvedDocument|null>} */
    const resolve = async ({ storageObjectId, tenantId, organizationId }) => {
        const response = await request(`/internal/documents/${encodeURIComponent(storageObjectId)}`, { tenantId, organizationId, label: "resolve" });
        if (response === NOT_FOUND) return null;
        const body = await response.json();
        return {
            storageProvider: "internal-documents",
            tenantId: body.tenant_id != null ? String(body.tenant_id) : null,
            organizationId: body.organization_id != null ? String(body.organization_id) : null,
            filename: body.filename,
            contentType: body.content_type,
            sizeBytes: Number(body.size_bytes),
            checksumSha256: body.checksum_sha256 ?? null,
            storageKey: body.storage_key ?? null,
        };
    };

    /** @returns {Promise<import("stream").Readable>} */
    const fetchContent = async ({ storageObjectId, tenantId, organizationId }) => {
        const response = await request(`/internal/documents/${encodeURIComponent(storageObjectId)}/content`, { tenantId, organizationId, label: "fetchContent" });
        if (response === NOT_FOUND || !response.body) {
            throw new Error(`document storage object "${storageObjectId}" has no content available`);
        }
        return Readable.fromWeb(response.body);
    };

    return { resolve, fetchContent };
};

module.exports = { createHttpDocumentStorage };
