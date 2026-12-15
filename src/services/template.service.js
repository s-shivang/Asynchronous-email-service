// Simple template CRUD, preview, archive, and safe delete.
// Templates are stored directly in email_templates (no versioning or layout builder).
// Updating or deleting a template never mutates previously accepted email_messages
// because rendered content is frozen onto email_messages at acceptance time.
const { AppError } = require("../errors/AppError");
const { createRepositories } = require("../repositories");
const { validateVariableSchema } = require("../templates/templateVariables");
const { renderTemplate } = require("../templates/templateRenderer");

const EMPTY_VARIABLE_SCHEMA = { type: "object", required: [], properties: {} };

const presentTemplate = (row) => ({
    id: row.id,
    scope_type: row.scope_type,
    tenant_id: row.tenant_id,
    organization_id: row.organization_id,
    template_code: row.template_code,
    name: row.name,
    description: row.description,
    category: row.category,
    event_code: row.event_code,
    subject_template: row.subject_template,
    html_template: row.html_template,
    text_template: row.text_template,
    variable_schema: row.variable_schema,
    sample_data: row.sample_data,
    active: row.active,
    created_by_user_id: row.created_by_user_id,
    updated_by_user_id: row.updated_by_user_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at,
});

/**
 * @param {{ env: object, logger: object, db: object, repositories?: object }} deps
 */
const createTemplateService = ({ env, logger, db, repositories = createRepositories() }) => {
    const resolveScopeColumns = (scope, scopeType) => {
        if (scopeType === "TENANT") return { tenantId: scope.tenantId, organizationId: null };
        return { tenantId: scope.tenantId, organizationId: scope.organizationId };
    };

    const validateSchemaOrThrow = (variableSchema) => {
        if (variableSchema === undefined) return undefined;
        const check = validateVariableSchema(variableSchema);
        if (!check.ok) {
            throw AppError.validation("Invalid variable_schema", check.errors.map((message) => ({ path: "variable_schema", message })));
        }
        return check.value;
    };

    const create = async ({ scope, body }) => {
        const { tenantId, organizationId } = resolveScopeColumns(scope, body.scope_type);
        const variableSchema = validateSchemaOrThrow(body.variable_schema) ?? EMPTY_VARIABLE_SCHEMA;

        const row = await repositories.templates.insert(db, {
            scopeType: body.scope_type,
            tenantId,
            organizationId,
            templateCode: body.template_code,
            name: body.name,
            description: body.description ?? null,
            category: body.category ?? null,
            eventCode: body.event_code ?? null,
            subjectTemplate: body.subject_template,
            htmlTemplate: body.html_template ?? null,
            textTemplate: body.text_template ?? null,
            variableSchema,
            sampleData: body.sample_data ?? null,
            active: body.active ?? true,
            userId: scope.userId,
            actorType: scope.actorType,
        });

        logger.info("template.created", { templateId: row.id, tenantId, organizationId, templateCode: row.template_code });
        return presentTemplate(row);
    };

    const getById = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.templates.findByIdInScopeAny(db, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Template not found");
        return presentTemplate(row);
    };

    const list = async ({ tenantId, organizationId, filters, page, limit }) => {
        const offset = (page - 1) * limit;
        const [items, total] = await Promise.all([
            repositories.templates.listInScope(db, { tenantId, organizationId, filters, limit, offset }),
            repositories.templates.countInScope(db, { tenantId, organizationId, filters }),
        ]);
        return { items: items.map(presentTemplate), pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) } };
    };

    const update = async ({ id, scope, body }) => {
        const existing = await repositories.templates.findByIdInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        if (!existing) throw AppError.notFound("Template not found");

        const nextHtml = body.html_template !== undefined ? body.html_template : existing.html_template;
        const nextText = body.text_template !== undefined ? body.text_template : existing.text_template;
        if (!nextHtml && !nextText) {
            throw AppError.validation("Template must retain at least html_template or text_template", [{ path: "html_template", message: "html_template or text_template is required" }]);
        }

        const variableSchema = validateSchemaOrThrow(body.variable_schema);
        const row = await repositories.templates.updateInScope(db, {
            id,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            name: body.name,
            description: body.description,
            category: body.category,
            eventCode: body.event_code,
            subjectTemplate: body.subject_template,
            htmlTemplate: body.html_template,
            textTemplate: body.text_template,
            variableSchema,
            sampleData: body.sample_data,
            active: body.active,
            userId: scope.userId,
        });
        if (!row) throw AppError.notFound("Template not found");
        logger.info("template.updated", { templateId: id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        return presentTemplate(row);
    };

    const archive = async ({ id, scope }) => {
        const row = await repositories.templates.archiveInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId, userId: scope.userId });
        if (!row) throw AppError.notFound("Template not found");
        logger.info("template.archived", { templateId: id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        return presentTemplate(row);
    };

    /**
     * Deletes a template if no active (DRAFT/QUEUED/PROCESSING/PAUSED) bulk job
     * still depends on it. Previously accepted email_messages already hold their
     * rendered content snapshot and have ON DELETE SET NULL on template_id.
     */
    const remove = async ({ id, scope }) => {
        const existing = await repositories.templates.findByIdInScopeAny(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        if (!existing) throw AppError.notFound("Template not found");

        const activeBulkJobs = await repositories.bulkJobs.countActiveByTemplateInScope(db, {
            templateId: id,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
        });
        if (activeBulkJobs > 0) {
            throw AppError.conflict("Cannot delete template while an active bulk job references it");
        }

        const deleted = await repositories.templates.deleteByIdInScope(db, {
            id,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
        });
        if (!deleted) throw AppError.notFound("Template not found");
        logger.info("template.deleted", { templateId: id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        return { id, deleted: true };
    };

    const preview = async ({ id, scope, body }) => {
        const template = await repositories.templates.findByIdInScopeAny(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        if (!template) throw AppError.notFound("Template not found");
        const data = body?.sample_data ?? template.sample_data ?? {};
        return renderTemplate({
            template,
            data,
            mode: "preview",
            maxHtmlBytes: env.EMAIL_RENDER_MAX_HTML_BYTES,
        });
    };

    return { create, getById, list, update, archive, remove, preview, presentTemplate };
};

module.exports = { createTemplateService, presentTemplate };
