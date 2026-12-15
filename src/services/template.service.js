// Template CRUD, draft/version lifecycle, publish, rollback, archive, and
// preview (spec §30-37, §52-58). One active DRAFT per template (spec §55):
// email_templates.current_draft_version_id is NULL whenever there is no
// version currently being edited. Publish/rollback both funnel through
// publishDraftTx so "create a version, then publish it" is the single
// code path for both a normal publish and a rollback-via-new-version
// (spec §36's preferred model).
const crypto = require("crypto");
const { AppError } = require("../errors/AppError");
const { createRepositories } = require("../repositories");
const { validateDesignerSchema } = require("../templates/designerSchema");
const { validateVariableSchema } = require("../templates/templateVariables");
const { validateForPublish } = require("../templates/templateValidator");
const { renderTemplate } = require("../templates/templateRenderer");

const EMPTY_DESIGNER_SCHEMA = { version: 1, blocks: [] };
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
    status: row.status,
    active: row.active,
    current_draft_version_id: row.current_draft_version_id,
    published_version_id: row.published_version_id,
    created_by_user_id: row.created_by_user_id,
    updated_by_user_id: row.updated_by_user_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at,
});

const presentVersion = (row) => ({
    id: row.id,
    template_id: row.template_id,
    version_no: row.version_no,
    version_status: row.version_status,
    subject_template: row.subject_template,
    preheader: row.preheader,
    designer_schema: row.designer_schema,
    compiled_html: row.compiled_html,
    compiled_text: row.compiled_text,
    variable_schema: row.variable_schema,
    sample_data: row.sample_data,
    layout_id: row.layout_id,
    checksum: row.checksum,
    source_version_id: row.source_version_id,
    created_by_user_id: row.created_by_user_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    published_at: row.published_at,
    published_by_user_id: row.published_by_user_id,
    archived_at: row.archived_at,
});

const checksumOf = (draft) =>
    crypto
        .createHash("sha256")
        .update(JSON.stringify({ subject_template: draft.subject_template, preheader: draft.preheader, designer_schema: draft.designer_schema, variable_schema: draft.variable_schema, layout_id: draft.layout_id }))
        .digest("hex");

/**
 * @param {{ env: object, logger: object, db: object, repositories?: object }} deps
 */
const createTemplateService = ({ env, logger, db, repositories = createRepositories() }) => {
    const resolveScopeColumns = (scope, scopeType) => {
        if (scopeType === "PLATFORM") return { tenantId: null, organizationId: null };
        if (scopeType === "TENANT") return { tenantId: scope.tenantId, organizationId: null };
        return { tenantId: scope.tenantId, organizationId: scope.organizationId }; // ORGANIZATION
    };

    // ------------------------------------------------------------------ CRUD
    const create = async ({ scope, body }) => {
        const { tenantId, organizationId } = resolveScopeColumns(scope, body.scope_type);
        // TENANT/ORGANIZATION scope templates are always created and read
        // back within the caller's OWN tenant/org -- never a fake platform
        // scope substituting tenant_id = 1 (spec §5), and never another
        // tenant's scope even if somehow requested (resolveScopeColumns only
        // ever derives from `scope`, never from the request body).
        const row = await db.withTransaction(async (client) => {
            const template = await repositories.templates.insert(client, {
                scopeType: body.scope_type,
                tenantId,
                organizationId,
                templateCode: body.template_code,
                name: body.name,
                description: body.description ?? null,
                category: body.category ?? null,
                eventCode: body.event_code ?? null,
                userId: scope.userId,
                actorType: scope.actorType,
            });
            const draft = await repositories.templateVersions.insertDraft(client, {
                templateId: template.id,
                versionNo: 1,
                designerSchema: EMPTY_DESIGNER_SCHEMA,
                variableSchema: EMPTY_VARIABLE_SCHEMA,
                userId: scope.userId,
                actorType: scope.actorType,
            });
            const updated = await repositories.templates.setDraftVersionInScope(client, { id: template.id, tenantId, organizationId, draftVersionId: draft.id });
            return { template: updated, draft };
        });
        logger.info("template.created", { templateId: row.template.id, tenantId, organizationId, templateCode: row.template.template_code });
        return { template: presentTemplate(row.template), draft_version: presentVersion(row.draft) };
    };

    const getById = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.templates.findByIdInScopeAny(db, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Template not found");
        return presentTemplate(row);
    };

    /** Internal helper (not exposed directly) -- loads + asserts ownership, used by every version/publish/rollback/preview/test-send operation. */
    const requireTemplateInScope = async (client, { id, tenantId, organizationId }) => {
        const row = await repositories.templates.findByIdInScopeAny(client, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Template not found");
        return row;
    };

    const list = async ({ tenantId, organizationId, filters, page, limit }) => {
        const offset = (page - 1) * limit;
        const [items, total] = await Promise.all([
            repositories.templates.listInScope(db, { tenantId, organizationId, includePlatform: true, filters, limit, offset }),
            repositories.templates.countInScope(db, { tenantId, organizationId, includePlatform: true, filters }),
        ]);
        return { items: items.map(presentTemplate), pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) } };
    };

    const update = async ({ id, scope, body }) => {
        const row = await repositories.templates.updateInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId, name: body.name, description: body.description, category: body.category, eventCode: body.event_code, active: body.active, userId: scope.userId });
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

    // --------------------------------------------------------------- Versions
    const listVersions = async ({ id, tenantId, organizationId }) => {
        await requireTemplateInScope(db, { id, tenantId, organizationId });
        const rows = await repositories.templateVersions.listByTemplate(db, { templateId: id });
        return rows.map(presentVersion);
    };

    const getVersion = async ({ id, versionId, tenantId, organizationId }) => {
        await requireTemplateInScope(db, { id, tenantId, organizationId });
        const row = await repositories.templateVersions.findByIdInScope(db, { id: versionId, templateId: id });
        if (!row) throw AppError.notFound("Template version not found");
        return presentVersion(row);
    };

    /** Creates a new DRAFT (spec §31). Rejects if a draft already exists (spec §55: one active draft at a time) unless the template has none. */
    const createVersion = async ({ id, scope, body }) => {
        const row = await db.withTransaction(async (client) => {
            const template = await repositories.templates.lockByIdInScope(client, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
            if (!template) throw AppError.notFound("Template not found");
            if (template.current_draft_version_id) {
                throw AppError.conflict("A draft version already exists for this template; edit it instead of creating another");
            }
            let source = null;
            if (body?.source_version_id) {
                source = await repositories.templateVersions.findByIdInScope(client, { id: body.source_version_id, templateId: id });
                if (!source) throw AppError.validation("source_version_id does not belong to this template", [{ path: "source_version_id", message: "not found" }]);
            }
            const versionNo = await repositories.templateVersions.nextVersionNo(client, { templateId: id });
            const draft = await repositories.templateVersions.insertDraft(client, {
                templateId: id,
                versionNo,
                subjectTemplate: source?.subject_template ?? null,
                preheader: source?.preheader ?? null,
                designerSchema: source?.designer_schema ?? EMPTY_DESIGNER_SCHEMA,
                variableSchema: source?.variable_schema ?? EMPTY_VARIABLE_SCHEMA,
                sampleData: source?.sample_data ?? null,
                layoutId: source?.layout_id ?? null,
                sourceVersionId: source?.id ?? null,
                userId: scope.userId,
                actorType: scope.actorType,
            });
            await repositories.templates.setDraftVersionInScope(client, { id, tenantId: scope.tenantId, organizationId: scope.organizationId, draftVersionId: draft.id });
            return draft;
        });
        logger.info("template.version.created", { templateId: id, versionId: row.id, versionNo: row.version_no });
        return presentVersion(row);
    };

    /** Edits a DRAFT's content (spec §31/§53-54, autosave-safe). Rejects non-DRAFT with 409, matching immutability. */
    const updateVersion = async ({ id, versionId, scope, body }) => {
        if (body.designer_schema !== undefined) {
            const check = validateDesignerSchema(body.designer_schema);
            if (!check.ok) throw AppError.validation("Invalid designer_schema", check.errors.map((message) => ({ path: "designer_schema", message })));
        }
        if (body.variable_schema !== undefined) {
            const check = validateVariableSchema(body.variable_schema);
            if (!check.ok) throw AppError.validation("Invalid variable_schema", check.errors.map((message) => ({ path: "variable_schema", message })));
        }
        if (body.layout_id) {
            const layout = await repositories.layouts.findByIdInScope(db, { id: body.layout_id, tenantId: scope.tenantId, organizationId: scope.organizationId, includePlatform: true });
            if (!layout) throw AppError.validation("layout_id does not resolve to an existing, active layout in scope", [{ path: "layout_id", message: "not found" }]);
        }

        const existing = await repositories.templateVersions.findByIdInScope(db, { id: versionId, templateId: id });
        if (!existing) throw AppError.notFound("Template version not found");
        if (existing.version_status !== "DRAFT") {
            throw AppError.conflict("Only a DRAFT version can be edited; publish creates immutable content", [{ path: "version_status", message: `current status is ${existing.version_status}` }]);
        }

        const row = await repositories.templateVersions.updateDraftInScope(db, {
            id: versionId,
            templateId: id,
            subjectTemplate: body.subject_template,
            preheader: body.preheader,
            designerSchema: body.designer_schema,
            variableSchema: body.variable_schema,
            sampleData: body.sample_data,
            layoutId: body.layout_id,
            ifUnmodifiedSince: body.if_unmodified_since,
        });
        if (!row) {
            // Either it stopped being a DRAFT concurrently, or the optimistic
            // lock (if_unmodified_since) no longer matches -- both are the
            // same "someone else changed this first" conflict to the caller.
            throw AppError.conflict("Template version could not be updated (it may have been modified concurrently or is no longer a draft)");
        }
        return presentVersion(row);
    };

    // ------------------------------------------------------------- Publish
    /** Shared by publish() and rollback(): validates + compiles + freezes a DRAFT version, inside the CALLER's transaction. */
    const publishDraftTx = async (client, { template, draft, scope, layout }) => {
        const validation = validateForPublish({
            draft: { subject_template: draft.subject_template, designer_schema: draft.designer_schema, variable_schema: draft.variable_schema, layout_id: draft.layout_id, sample_data: draft.sample_data },
            layout,
            template: { scope_type: template.scope_type, tenant_id: template.tenant_id, organization_id: template.organization_id },
            maxHtmlBytes: env.EMAIL_RENDER_MAX_HTML_BYTES,
        });
        if (!validation.ok) {
            throw AppError.unprocessable("Template draft failed publish validation", validation.errors.map((message) => ({ path: "draft", message })));
        }

        const compiled = renderTemplate({
            version: { subject_template: draft.subject_template, designer_schema: draft.designer_schema, variable_schema: draft.variable_schema },
            layout: layout ? { designer_schema: layout.designer_schema } : null,
            data: draft.sample_data || {},
            mode: "preview",
            maxHtmlBytes: env.EMAIL_RENDER_MAX_HTML_BYTES,
        });

        const published = await repositories.templateVersions.publishInScope(client, {
            id: draft.id,
            templateId: template.id,
            compiledHtml: compiled.html,
            compiledText: compiled.text,
            checksum: checksumOf(draft),
            userId: scope.userId,
        });
        if (!published) throw AppError.conflict("Template version is no longer a draft; it may have already been published");

        if (template.published_version_id) {
            await repositories.templateVersions.supersedeInScope(client, { id: template.published_version_id, templateId: template.id });
        }
        const updatedTemplate = await repositories.templates.applyPublishInScope(client, { id: template.id, tenantId: template.tenant_id ?? scope.tenantId, organizationId: template.organization_id ?? scope.organizationId, publishedVersionId: published.id, userId: scope.userId });
        return { template: updatedTemplate, version: published };
    };

    const loadLayoutForVersion = async (client, version, scope) => {
        if (!version.layout_id) return null;
        return repositories.layouts.findByIdInScope(client, { id: version.layout_id, tenantId: scope.tenantId, organizationId: scope.organizationId, includePlatform: true });
    };

    const publish = async ({ id, scope }) => {
        const result = await db.withTransaction(async (client) => {
            const template = await repositories.templates.lockByIdInScope(client, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
            if (!template) throw AppError.notFound("Template not found");
            if (!template.current_draft_version_id) throw AppError.conflict("Template has no draft version to publish");
            const draft = await repositories.templateVersions.findByIdInScope(client, { id: template.current_draft_version_id, templateId: id });
            if (!draft || draft.version_status !== "DRAFT") throw AppError.conflict("Template's current draft is not in a publishable state");
            const layout = await loadLayoutForVersion(client, draft, scope);
            return publishDraftTx(client, { template, draft, scope, layout });
        });
        logger.info("template.published", { templateId: id, versionId: result.version.id, versionNo: result.version.version_no });
        return { template: presentTemplate(result.template), version: presentVersion(result.version) };
    };

    // ------------------------------------------------------------- Rollback
    /**
     * Rollback (spec §36, preferred model): clone the target historical
     * version's content into a NEW draft (never mutates the historical row),
     * then publish that new draft through the exact same path as publish().
     * History stays monotonically increasing; the target version is untouched.
     */
    const rollback = async ({ id, scope, body }) => {
        const result = await db.withTransaction(async (client) => {
            const template = await repositories.templates.lockByIdInScope(client, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
            if (!template) throw AppError.notFound("Template not found");
            if (template.current_draft_version_id) {
                throw AppError.conflict("Template already has a pending draft; resolve or discard it before rolling back");
            }
            const target = await repositories.templateVersions.findByIdInScope(client, { id: body.target_version_id, templateId: id });
            if (!target || !["PUBLISHED", "SUPERSEDED"].includes(target.version_status)) {
                throw AppError.validation("target_version_id must reference a previously published version of this template", [{ path: "target_version_id", message: "not found or never published" }]);
            }
            const versionNo = await repositories.templateVersions.nextVersionNo(client, { templateId: id });
            const draft = await repositories.templateVersions.insertDraft(client, {
                templateId: id,
                versionNo,
                subjectTemplate: target.subject_template,
                preheader: target.preheader,
                designerSchema: target.designer_schema,
                variableSchema: target.variable_schema,
                sampleData: target.sample_data,
                layoutId: target.layout_id,
                sourceVersionId: target.id,
                userId: scope.userId,
                actorType: scope.actorType,
            });
            const layout = await loadLayoutForVersion(client, draft, scope);
            return publishDraftTx(client, { template, draft, scope, layout });
        });
        logger.info("template.rolled_back", { templateId: id, newVersionId: result.version.id, fromVersionId: body.target_version_id });
        return { template: presentTemplate(result.template), version: presentVersion(result.version) };
    };

    // ------------------------------------------------------------- Preview
    /** spec §32-33: same renderer as send (mode "preview" -- missing required vars become warnings, never a hard failure); never touches email_messages/outbox. */
    const preview = async ({ id, scope, body }) => {
        const template = await requireTemplateInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        const versionId = body?.version_id || template.current_draft_version_id || template.published_version_id;
        if (!versionId) throw AppError.unprocessable("Template has no draft or published version to preview");
        const version = await repositories.templateVersions.findByIdInScope(db, { id: versionId, templateId: id });
        if (!version) throw AppError.notFound("Template version not found");
        const layout = await loadLayoutForVersion(db, version, scope);
        const data = body?.sample_data ?? version.sample_data ?? {};
        const rendered = renderTemplate({
            version: { subject_template: version.subject_template || "", designer_schema: version.designer_schema, variable_schema: version.variable_schema },
            layout: layout ? { designer_schema: layout.designer_schema } : null,
            data,
            mode: "preview",
            maxHtmlBytes: env.EMAIL_RENDER_MAX_HTML_BYTES,
        });
        return rendered;
    };

    return { create, getById, list, update, archive, listVersions, getVersion, createVersion, updateVersion, publish, rollback, preview, requireTemplateInScope, presentTemplate, presentVersion };
};

module.exports = { createTemplateService, presentTemplate, presentVersion };
