// Resolves an active email template by template_code within the caller's
// tenant/organization scope: ORGANIZATION override takes precedence over a
// shared TENANT-level template. Never crosses tenant boundaries.
const { createRepositories } = require("../repositories");

class TemplateResolutionError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "TemplateResolutionError";
        this.code = code; // TEMPLATE_NOT_FOUND
    }
}

/**
 * @param {{ db: object, repositories?: object }} deps
 */
const createTemplateResolver = ({ db, repositories = createRepositories() }) => ({
    /**
     * @returns {Promise<{ template: object }>}
     * @throws {TemplateResolutionError}
     */
    resolve: async ({ tenantId, organizationId, templateCode }) => {
        const template = await repositories.templates.resolveByCode(db, { tenantId, organizationId, templateCode });
        if (!template) {
            throw new TemplateResolutionError("TEMPLATE_NOT_FOUND", `no active template resolves for template_code "${templateCode}" in this scope`);
        }
        return { template };
    },
});

module.exports = { createTemplateResolver, TemplateResolutionError };
