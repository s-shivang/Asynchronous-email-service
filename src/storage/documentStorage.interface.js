// Trusted internal document/storage contract (Phase 14, attachments spec
// 1.1: "Email Service resolves the object through a trusted internal
// storage/document contract"). Every implementation of this interface --
// today an HTTP adapter against wherever the platform's document service
// actually lives, later possibly others -- satisfies the SAME shape, so
// nothing above this boundary (attachmentResolution.service.js,
// smtpEmailExecutor.js) depends on a storage-provider-specific detail. Same
// architectural pattern as provider.interface.js for email providers.
//
// @typedef {Object} ResolvedDocument
// @property {string} storageProvider   e.g. "internal-documents" -- identifies WHICH storage backend this came from
// @property {string} tenantId          the object's OWN declared owner -- compared against the requester's scope by the CALLER (never trusted blindly, spec 1.2 "prove tenant/org ownership")
// @property {string} organizationId
// @property {string} filename          untrusted-origin (may reflect an end-user upload) -- always sanitized by the caller before use
// @property {string} contentType
// @property {number} sizeBytes
// @property {string|null} checksumSha256
// @property {string|null} storageKey   opaque internal key/path, informational only -- never interpreted as a filesystem path

/**
 * @param {unknown} storage
 * @returns {boolean}
 */
const isValidDocumentStorage = (storage) => Boolean(storage) && typeof storage.resolve === "function" && typeof storage.fetchContent === "function";

module.exports = { isValidDocumentStorage };
