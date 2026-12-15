// Layout CRUD (spec §27-29). Same scope model/validation shape as
// template.service.js; layouts are simpler -- no draft/publish lifecycle,
// just an editable, scoped, restricted-block designer_schema.
const { AppError } = require("../errors/AppError");
const { createRepositories } = require("../repositories");
const { validateLayoutDesignerSchema } = require("../templates/designerSchema");

const presentLayout = (row) => ({
    id: row.id,
    scope_type: row.scope_type,
    tenant_id: row.tenant_id,
    organization_id: row.organization_id,
    layout_code: row.layout_code,
    name: row.name,
    designer_schema: row.designer_schema,
    active: row.active,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at,
});

const DEFAULT_DESIGNER_SCHEMA = { version: 1, styles: { maxWidthPx: 600, backgroundColor: "#f4f4f5", contentBackgroundColor: "#ffffff", textColor: "#111111" }, header: [], footer: [] };

const createLayoutService = ({ logger, db, repositories = createRepositories() }) => {
    const resolveScopeColumns = (scope, scopeType) => {
        if (scopeType === "PLATFORM") return { tenantId: null, organizationId: null };
        if (scopeType === "TENANT") return { tenantId: scope.tenantId, organizationId: null };
        return { tenantId: scope.tenantId, organizationId: scope.organizationId };
    };

    const create = async ({ scope, body }) => {
        const designerSchema = body.designer_schema ?? DEFAULT_DESIGNER_SCHEMA;
        const check = validateLayoutDesignerSchema(designerSchema);
        if (!check.ok) throw AppError.validation("Invalid designer_schema", check.errors.map((message) => ({ path: "designer_schema", message })));
        const { tenantId, organizationId } = resolveScopeColumns(scope, body.scope_type);
        const row = await repositories.layouts.insert(db, {
            scopeType: body.scope_type,
            tenantId,
            organizationId,
            userId: scope.userId,
            actorType: scope.actorType,
            layoutCode: body.layout_code,
            name: body.name,
            designerSchema: check.value,
        });
        logger.info("layout.created", { layoutId: row.id, tenantId, organizationId });
        return presentLayout(row);
    };

    const list = async ({ tenantId, organizationId }) => {
        const rows = await repositories.layouts.listInScope(db, { tenantId, organizationId, includePlatform: true });
        return rows.map(presentLayout);
    };

    const getById = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.layouts.findByIdInScope(db, { id, tenantId, organizationId, includePlatform: true });
        if (!row) throw AppError.notFound("Layout not found");
        return presentLayout(row);
    };

    const update = async ({ id, scope, body }) => {
        let designerSchema;
        if (body.designer_schema !== undefined) {
            const check = validateLayoutDesignerSchema(body.designer_schema);
            if (!check.ok) throw AppError.validation("Invalid designer_schema", check.errors.map((message) => ({ path: "designer_schema", message })));
            designerSchema = check.value;
        }
        const row = await repositories.layouts.updateInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId, name: body.name, designerSchema, active: body.active });
        if (!row) throw AppError.notFound("Layout not found");
        logger.info("layout.updated", { layoutId: id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        return presentLayout(row);
    };

    const archive = async ({ id, scope }) => {
        const row = await repositories.layouts.archiveInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        if (!row) throw AppError.notFound("Layout not found");
        logger.info("layout.archived", { layoutId: id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        return presentLayout(row);
    };

    return { create, list, getById, update, archive };
};

module.exports = { createLayoutService, presentLayout };
