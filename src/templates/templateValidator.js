// Full publish-time validation (spec §35): a draft may only become PUBLISHED
// if every one of these holds. Each failure is collected (not fail-fast) so
// an editor gets the complete error list in one round trip.
const { validateDesignerSchema } = require("./designerSchema");
const { validateVariableSchema } = require("./templateVariables");
const { renderTemplate } = require("./templateRenderer");

/**
 * @param {{ draft: { subject_template: string|null, designer_schema: object, variable_schema: object, layout_id: string|null, sample_data: object|null },
 *           layout: { id: string, scope_type: string, tenant_id: string|null, organization_id: string|null, designer_schema: object } | null,
 *           template: { scope_type: string, tenant_id: string|null, organization_id: string|null },
 *           maxHtmlBytes?: number }} input
 * @returns {{ ok: boolean, errors: string[] }}
 */
const validateForPublish = ({ draft, layout, template, maxHtmlBytes }) => {
    const errors = [];

    if (!draft.subject_template || !draft.subject_template.trim()) {
        errors.push("subject_template is required to publish");
    }

    const designerCheck = validateDesignerSchema(draft.designer_schema);
    if (!designerCheck.ok) {
        errors.push(...designerCheck.errors.map((e) => `designer_schema: ${e}`));
    }

    const variableCheck = validateVariableSchema(draft.variable_schema);
    if (!variableCheck.ok) {
        errors.push(...variableCheck.errors.map((e) => `variable_schema: ${e}`));
    }

    if (draft.layout_id) {
        if (!layout) {
            errors.push("layout_id does not resolve to an existing, active layout");
        } else {
            // A tenant/org template must not reference a wrong-scope layout
            // (spec §28): PLATFORM layouts are usable by anyone; a TENANT
            // layout must belong to the same tenant; an ORGANIZATION layout
            // must belong to the same tenant+organization.
            const compatible =
                layout.scope_type === "PLATFORM" ||
                (layout.scope_type === "TENANT" && layout.tenant_id === template.tenant_id) ||
                (layout.scope_type === "ORGANIZATION" && layout.tenant_id === template.tenant_id && layout.organization_id === template.organization_id);
            if (!compatible) errors.push("layout_id belongs to a different tenant/organization scope than this template");
        }
    }

    // Compile-check: render with sample_data (or {}) to catch any renderer
    // exception before this becomes the production path. Never throws past
    // this function -- a renderer error is collected as a validation error.
    if (designerCheck.ok && variableCheck.ok && (!draft.layout_id || layout)) {
        try {
            renderTemplate({
                version: { subject_template: draft.subject_template || "", designer_schema: designerCheck.value, variable_schema: variableCheck.value },
                layout: layout ? { designer_schema: layout.designer_schema } : null,
                data: draft.sample_data || {},
                mode: "preview",
                maxHtmlBytes,
            });
        } catch (error) {
            errors.push(`renderer compile check failed: ${error.message}`);
        }
    }

    return { ok: errors.length === 0, errors };
};

module.exports = { validateForPublish };
