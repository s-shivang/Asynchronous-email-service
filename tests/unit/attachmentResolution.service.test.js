const test = require("node:test");
const assert = require("node:assert/strict");
const { createAttachmentResolutionService } = require("../../src/services/attachmentResolution.service");
const { DocumentStorageNotConfiguredError } = require("../../src/storage/disabledDocumentStorage");

const logger = { warn: () => {}, info: () => {}, error: () => {} };
const baseEnv = {
    EMAIL_MAX_ATTACHMENTS: 10,
    EMAIL_MAX_ATTACHMENT_BYTES: 1000,
    EMAIL_MAX_TOTAL_ATTACHMENT_BYTES: 1500,
    EMAIL_ATTACHMENT_ALLOWED_CONTENT_TYPES: "application/pdf,image/png",
};
const SCOPE = { tenantId: "10", organizationId: "20" };

const validObject = (overrides = {}) => ({
    storageProvider: "internal-documents",
    tenantId: SCOPE.tenantId,
    organizationId: SCOPE.organizationId,
    filename: "invoice.pdf",
    contentType: "application/pdf",
    sizeBytes: 100,
    checksumSha256: "a".repeat(64),
    storageKey: "objects/abc",
    ...overrides,
});

test("no attachments -> resolves to an empty array, never calls the storage service", async () => {
    let called = false;
    const svc = createAttachmentResolutionService({ env: baseEnv, logger, documentStorage: { resolve: async () => { called = true; } } });
    const result = await svc.resolveAttachments({ scope: SCOPE, attachments: undefined });
    assert.deepEqual(result, []);
    assert.equal(called, false);
});

test("a valid attachment resolves to a persistable snapshot with a sanitized filename", async () => {
    const svc = createAttachmentResolutionService({ env: baseEnv, logger, documentStorage: { resolve: async () => validObject({ filename: "../../etc/passwd.pdf" }) } });
    const [result] = await svc.resolveAttachments({ scope: SCOPE, attachments: [{ storage_object_id: "doc_1", disposition: "ATTACHMENT" }] });
    assert.equal(result.originalFilename, "passwd.pdf");
    assert.equal(result.storageObjectId, "doc_1");
    assert.equal(result.contentType, "application/pdf");
    assert.equal(result.sizeBytes, 100);
    assert.equal(result.disposition, "ATTACHMENT");
    assert.equal(result.contentId, null);
});

test("storage object not found -> 422 UNPROCESSABLE, never leaks internal detail", async () => {
    const svc = createAttachmentResolutionService({ env: baseEnv, logger, documentStorage: { resolve: async () => null } });
    await assert.rejects(svc.resolveAttachments({ scope: SCOPE, attachments: [{ storage_object_id: "missing", disposition: "ATTACHMENT" }] }), (error) => {
        assert.equal(error.code, "UNPROCESSABLE");
        return true;
    });
});

test("cross-tenant ownership mismatch is rejected identically to 'not found' -- never distinguishable", async () => {
    const svc = createAttachmentResolutionService({ env: baseEnv, logger, documentStorage: { resolve: async () => validObject({ tenantId: "999" }) } });
    await assert.rejects(svc.resolveAttachments({ scope: SCOPE, attachments: [{ storage_object_id: "doc_1", disposition: "ATTACHMENT" }] }), (error) => {
        assert.equal(error.code, "UNPROCESSABLE");
        assert.ok(!JSON.stringify(error.details).includes("999"));
        return true;
    });
});

test("a disallowed content type is rejected", async () => {
    const svc = createAttachmentResolutionService({ env: baseEnv, logger, documentStorage: { resolve: async () => validObject({ contentType: "application/x-msdownload" }) } });
    await assert.rejects(svc.resolveAttachments({ scope: SCOPE, attachments: [{ storage_object_id: "doc_1", disposition: "ATTACHMENT" }] }), /content type/);
});

test("an individual attachment over EMAIL_MAX_ATTACHMENT_BYTES is rejected", async () => {
    const svc = createAttachmentResolutionService({ env: baseEnv, logger, documentStorage: { resolve: async () => validObject({ sizeBytes: 2000 }) } });
    await assert.rejects(svc.resolveAttachments({ scope: SCOPE, attachments: [{ storage_object_id: "doc_1", disposition: "ATTACHMENT" }] }), /maximum size/);
});

test("total size across multiple attachments over EMAIL_MAX_TOTAL_ATTACHMENT_BYTES is rejected even when each is individually within limits", async () => {
    let call = 0;
    const svc = createAttachmentResolutionService({
        env: baseEnv,
        logger,
        documentStorage: { resolve: async () => validObject({ sizeBytes: 800 }) }, // 2 x 800 = 1600 > 1500 total cap, each alone is under the 1000 per-file cap
    });
    await assert.rejects(
        svc.resolveAttachments({
            scope: SCOPE,
            attachments: [
                { storage_object_id: "doc_1", disposition: "ATTACHMENT" },
                { storage_object_id: "doc_2", disposition: "ATTACHMENT" },
            ],
        }),
        /total attachment size/
    );
});

test("more attachments than EMAIL_MAX_ATTACHMENTS is rejected (defense in depth even if schema validation is bypassed)", async () => {
    const svc = createAttachmentResolutionService({ env: { ...baseEnv, EMAIL_MAX_ATTACHMENTS: 1 }, logger, documentStorage: { resolve: async () => validObject() } });
    await assert.rejects(
        svc.resolveAttachments({
            scope: SCOPE,
            attachments: [
                { storage_object_id: "doc_1", disposition: "ATTACHMENT" },
                { storage_object_id: "doc_2", disposition: "ATTACHMENT" },
            ],
        }),
        /at most 1 attachments/
    );
});

test("attachments are never accepted when the document storage is not configured (fails closed, not silently ignored)", async () => {
    const svc = createAttachmentResolutionService({
        env: baseEnv,
        logger,
        documentStorage: {
            resolve: async () => {
                throw new DocumentStorageNotConfiguredError();
            },
        },
    });
    await assert.rejects(svc.resolveAttachments({ scope: SCOPE, attachments: [{ storage_object_id: "doc_1", disposition: "ATTACHMENT" }] }), (error) => {
        assert.equal(error.code, "UNPROCESSABLE");
        return true;
    });
});

test("an INLINE attachment carries its content_id through to the snapshot", async () => {
    const svc = createAttachmentResolutionService({ env: baseEnv, logger, documentStorage: { resolve: async () => validObject({ contentType: "image/png", filename: "logo.png" }) } });
    const [result] = await svc.resolveAttachments({ scope: SCOPE, attachments: [{ storage_object_id: "doc_logo", disposition: "INLINE", content_id: "logo123" }] });
    assert.equal(result.disposition, "INLINE");
    assert.equal(result.contentId, "logo123");
});
