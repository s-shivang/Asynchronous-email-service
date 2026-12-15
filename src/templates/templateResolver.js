// Template resolution hierarchy (spec §7/§44): ORGANIZATION override >
// TENANT override > PLATFORM default, matched by template_code. Used both at
// email acceptance (to lock template_id/template_version_id onto the
// message, spec §42) and by the /internal/templates read APIs that need to
// show "what would this tenant/org actually get". Never lets a tenant read
// another tenant's override (repository query is scope-bounded, spec §7).
const { createRepositories } = require("../repositories");

class TemplateResolutionError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "TemplateResolutionError";
        this.code = code; // TEMPLATE_NOT_FOUND | TEMPLATE_NOT_PUBLISHED
    }
}

/**
 * @param {{ db: object, repositories?: object }} deps
 */
const createTemplateResolver = ({ db, repositories = createRepositories() }) => ({
    /**
     * @returns {Promise<{ template: object, version: object }>}
     * @throws {TemplateResolutionError}
     */
    resolve: async ({ tenantId, organizationId, templateCode }) => {
        const template = await repositories.templates.resolveByCode(db, { tenantId, organizationId, templateCode });
        if (!template) {
            throw new TemplateResolutionError("TEMPLATE_NOT_FOUND", `no active, published template resolves for template_code "${templateCode}" in this scope`);
        }
        if (!template.published_version_id) {
            // Should be unreachable given resolveByCode's own predicate, kept as a defensive invariant check.
            throw new TemplateResolutionError("TEMPLATE_NOT_PUBLISHED", `template "${templateCode}" has no published version`);
        }
        const version = await repositories.templateVersions.findById(db, { id: template.published_version_id });
        if (!version || version.version_status !== "PUBLISHED") {
            throw new TemplateResolutionError("TEMPLATE_NOT_PUBLISHED", `template "${templateCode}"'s published version is not in a usable state`);
        }
        return { template, version };
    },
});

module.exports = { createTemplateResolver, TemplateResolutionError };
