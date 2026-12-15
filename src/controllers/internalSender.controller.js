const { AppError } = require("../errors/AppError");
const { parseBigIntId } = require("../validators/internalHeaders");

const createInternalSenderController = ({ services }) => {
    const idParam = (req) => {
        const parsed = parseBigIntId(req.params.id);
        if (!parsed.ok) throw AppError.notFound("Sender identity not found");
        return parsed.value;
    };

    const create = async (req, res) => {
        const data = await services.senderIdentity.create({ scope: req.internalContext, body: req.body });
        return res.status(201).json({ success: true, data });
    };

    const list = async (req, res) => {
        const data = await services.senderIdentity.list({ tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    const getById = async (req, res) => {
        const data = await services.senderIdentity.getById({ id: idParam(req), tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    const update = async (req, res) => {
        const data = await services.senderIdentity.update({ id: idParam(req), scope: req.internalContext, body: req.body });
        return res.status(200).json({ success: true, data });
    };

    const archive = async (req, res) => {
        const data = await services.senderIdentity.archive({ id: idParam(req), tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    return { create, list, getById, update, archive };
};

module.exports = { createInternalSenderController };
