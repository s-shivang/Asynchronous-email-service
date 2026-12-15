const { createHttpDocumentStorage } = require("./httpDocumentStorage");
const { createDisabledDocumentStorage } = require("./disabledDocumentStorage");

/**
 * @param {{ env: object, logger: object }} deps
 * @returns {import("./documentStorage.interface")}
 */
const createDocumentStorage = ({ env, logger }) => {
    if (!env.EMAIL_DOCUMENT_STORAGE_BASE_URL) {
        return createDisabledDocumentStorage();
    }
    return createHttpDocumentStorage({ env, logger });
};

module.exports = { createDocumentStorage };
