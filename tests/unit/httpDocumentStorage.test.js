const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("stream");
const { createHttpDocumentStorage } = require("../../src/storage/httpDocumentStorage");

const env = { EMAIL_DOCUMENT_STORAGE_BASE_URL: "https://storage.internal.example/", EMAIL_DOCUMENT_STORAGE_TOKEN: "a".repeat(20), EMAIL_DOCUMENT_STORAGE_TIMEOUT_MS: 1000 };
const logger = { warn: () => {}, error: () => {}, info: () => {} };

test("resolve() calls the expected URL/headers and maps the response into the ResolvedDocument shape", async () => {
    let seenUrl;
    let seenHeaders;
    const fetchImpl = async (url, options) => {
        seenUrl = url;
        seenHeaders = options.headers;
        return { status: 200, ok: true, json: async () => ({ tenant_id: 10, organization_id: 20, filename: "invoice.pdf", content_type: "application/pdf", size_bytes: 500, checksum_sha256: "a".repeat(64), storage_key: "objects/abc" }) };
    };
    const storage = createHttpDocumentStorage({ env, logger, fetchImpl });
    const result = await storage.resolve({ storageObjectId: "doc_1", tenantId: "10", organizationId: "20" });

    assert.equal(seenUrl, "https://storage.internal.example/internal/documents/doc_1");
    assert.equal(seenHeaders.Authorization, `Bearer ${env.EMAIL_DOCUMENT_STORAGE_TOKEN}`);
    assert.equal(seenHeaders["X-Tenant-Id"], "10");
    assert.equal(seenHeaders["X-Organization-Id"], "20");
    assert.equal(result.tenantId, "10");
    assert.equal(result.organizationId, "20");
    assert.equal(result.filename, "invoice.pdf");
    assert.equal(result.sizeBytes, 500);
});

test("resolve() returns null on a 404 (object not found)", async () => {
    const storage = createHttpDocumentStorage({ env, logger, fetchImpl: async () => ({ status: 404, ok: false }) });
    const result = await storage.resolve({ storageObjectId: "missing", tenantId: "10", organizationId: "20" });
    assert.equal(result, null);
});

test("resolve() throws on an unexpected HTTP status (never silently treats it as not-found)", async () => {
    const storage = createHttpDocumentStorage({ env, logger, fetchImpl: async () => ({ status: 500, ok: false }) });
    await assert.rejects(storage.resolve({ storageObjectId: "doc_1", tenantId: "10", organizationId: "20" }));
});

test("resolve() aborts and rejects when the request exceeds EMAIL_DOCUMENT_STORAGE_TIMEOUT_MS", async () => {
    const shortTimeoutEnv = { ...env, EMAIL_DOCUMENT_STORAGE_TIMEOUT_MS: 20 };
    const fetchImpl = (url, options) =>
        new Promise((_, reject) => {
            options.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        });
    const storage = createHttpDocumentStorage({ env: shortTimeoutEnv, logger, fetchImpl });
    await assert.rejects(storage.resolve({ storageObjectId: "doc_1", tenantId: "10", organizationId: "20" }));
});

test("fetchContent() streams the response body as a Node Readable", async () => {
    const fetchImpl = async () => ({ status: 200, ok: true, body: Readable.toWeb(Readable.from([Buffer.from("hello")])) });
    const storage = createHttpDocumentStorage({ env, logger, fetchImpl });
    const stream = await storage.fetchContent({ storageObjectId: "doc_1", tenantId: "10", organizationId: "20" });
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), "hello");
});

test("fetchContent() throws when the object is not found", async () => {
    const storage = createHttpDocumentStorage({ env, logger, fetchImpl: async () => ({ status: 404, ok: false }) });
    await assert.rejects(storage.fetchContent({ storageObjectId: "missing", tenantId: "10", organizationId: "20" }));
});
