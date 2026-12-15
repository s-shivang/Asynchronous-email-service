const { AppError } = require("../errors/AppError");
const { parseBigIntId } = require("../validators/internalHeaders");

const createInternalLayoutController = ({ services }) => {
    const idParam = (req) => {
        const parsed = parseBigIntId(req.params.id);
        if (!parsed.ok) throw AppError.notFound("Layout not found");
        return parsed.value;
    };
    const scopeOf = (req) => ({ tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });

    const create = async (req, res) => {
        const data = await services.layout.create({ scope: req.internalContext, body: req.body });
        return res.status(201).json({ success: true, data });
    };
    const list = async (req, res) => {
        const data = await services.layout.list(scopeOf(req));
        return res.status(200).json({ success: true, data });
    };
    const getById = async (req, res) => {
        const data = await services.layout.getById({ id: idParam(req), ...scopeOf(req) });
        return res.status(200).json({ success: true, data });
    };
    const update = async (req, res) => {
        const data = await services.layout.update({ id: idParam(req), scope: req.internalContext, body: req.body });
        return res.status(200).json({ success: true, data });
    };
    const archive = async (req, res) => {
        const data = await services.layout.archive({ id: idParam(req), scope: req.internalContext });
        return res.status(200).json({ success: true, data });
    };

    return { create, list, getById, update, archive };
};

module.exports = { createInternalLayoutController };
