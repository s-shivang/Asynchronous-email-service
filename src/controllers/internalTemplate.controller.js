const { AppError } = require("../errors/AppError");
const { parseBigIntId } = require("../validators/internalHeaders");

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
            active: rest.active,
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

    const remove = async (req, res) => {
        const data = await services.template.remove({ id: idParam(req), scope: req.internalContext });
        return res.status(200).json({ success: true, data });
    };

    const preview = async (req, res) => {
        const data = await services.template.preview({ id: idParam(req), scope: req.internalContext, body: req.body });
        return res.status(200).json({ success: true, data });
    };

    const testSend = async (req, res) => {
        const result = await services.templateTestSend.send({ id: idParam(req), scope: req.internalContext, body: req.body, requestId: req.internalContext.requestId });
        return res.status(202).json({ success: true, data: { email_id: result.emailId, status: result.status } });
    };

    return { create, list, getById, update, archive, remove, preview, testSend };
};

module.exports = { createInternalTemplateController };
