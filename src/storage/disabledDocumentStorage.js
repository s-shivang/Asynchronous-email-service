// Default document storage when EMAIL_DOCUMENT_STORAGE_BASE_URL is unset --
// fails CLOSED (a clear, immediate error) rather than silently accepting an
// attachment it has no way to actually resolve/fetch later. A deployment
// that never uses attachments pays no cost; one that does gets a loud,
// unambiguous configuration error instead of a queued email that can never
// actually be sent with its attachment.
class DocumentStorageNotConfiguredError extends Error {
    constructor() {
        super("Attachments are not configured for this deployment (EMAIL_DOCUMENT_STORAGE_BASE_URL is unset)");
        this.name = "DocumentStorageNotConfiguredError";
    }
}

const createDisabledDocumentStorage = () => ({
    resolve: async () => {
        throw new DocumentStorageNotConfiguredError();
    },
    fetchContent: async () => {
        throw new DocumentStorageNotConfiguredError();
    },
});

module.exports = { createDisabledDocumentStorage, DocumentStorageNotConfiguredError };
