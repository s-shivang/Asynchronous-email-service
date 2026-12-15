const { AppError } = require("../errors/AppError");
const { parseBigIntId } = require("../validators/internalHeaders");

// Thin handlers: scope comes from req.internalContext, bodies/queries are
// already validated, template.service.js/templateTestSend.service.js own
// every business rule.
const createInternalTemplateController = ({ services }) => {
    const idParam = (req, key = "id") => {
        const parsed = parseBigIntId(req.params[key]);
        if (!parsed.ok) throw AppError.notFound("Not found");
        return parsed.value;
    };

    const scopeOf = (req) => ({ tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });

    const create = async (req, res) => {
        const data = await services.template.create({ scope: req.internalContext, body: req.body });
        return res.status(201).json({ success: true, data });
    };

    const list = async (req, res) => {
        const { page, limit, ...rest } = req.query;
        const filters = {
            status: rest.status,
            scopeType: rest.scope_type,
            category: rest.category,
            eventCode: rest.event_code,
            search: rest.search,
            includeArchived: rest.include_archived,
        };
        const data = await services.template.list({ ...scopeOf(req), filters, page, limit });
        return res.status(200).json({ success: true, data });
    };

    const getById = async (req, res) => {
        const data = await services.template.getById({ id: idParam(req), ...scopeOf(req) });
        return res.status(200).json({ success: true, data });
    };

    const update = async (req, res) => {
        const data = await services.template.update({ id: idParam(req), scope: req.internalContext, body: req.body });
        return res.status(200).json({ success: true, data });
    };

    const archive = async (req, res) => {
        const data = await services.template.archive({ id: idParam(req), scope: req.internalContext });
        return res.status(200).json({ success: true, data });
    };

    const listVersions = async (req, res) => {
        const data = await services.template.listVersions({ id: idParam(req), ...scopeOf(req) });
        return res.status(200).json({ success: true, data });
    };

    const getVersion = async (req, res) => {
        const data = await services.template.getVersion({ id: idParam(req), versionId: idParam(req, "versionId"), ...scopeOf(req) });
        return res.status(200).json({ success: true, data });
    };

    const createVersion = async (req, res) => {
        const data = await services.template.createVersion({ id: idParam(req), scope: req.internalContext, body: req.body });
        return res.status(201).json({ success: true, data });
    };

    const updateVersion = async (req, res) => {
        const data = await services.template.updateVersion({ id: idParam(req), versionId: idParam(req, "versionId"), scope: req.internalContext, body: req.body });
        return res.status(200).json({ success: true, data });
    };

    const preview = async (req, res) => {
        const data = await services.template.preview({ id: idParam(req), scope: req.internalContext, body: req.body });
        return res.status(200).json({ success: true, data });
    };

    const publish = async (req, res) => {
        const data = await services.template.publish({ id: idParam(req), scope: req.internalContext });
        return res.status(200).json({ success: true, data });
    };

    const rollback = async (req, res) => {
        const data = await services.template.rollback({ id: idParam(req), scope: req.internalContext, body: req.body });
        return res.status(200).json({ success: true, data });
    };

    const testSend = async (req, res) => {
        const result = await services.templateTestSend.send({ id: idParam(req), scope: req.internalContext, body: req.body, requestId: req.internalContext.requestId });
        return res.status(202).json({ success: true, data: { email_id: result.emailId, status: result.status } });
    };

    return { create, list, getById, update, archive, listVersions, getVersion, createVersion, updateVersion, preview, publish, rollback, testSend };
};

module.exports = { createInternalTemplateController };
