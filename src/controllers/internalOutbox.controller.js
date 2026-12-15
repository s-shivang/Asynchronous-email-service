const { AppError } = require("../errors/AppError");
const { parseBigIntId } = require("../validators/internalHeaders");

// Thin handlers: scope comes from req.internalContext, outboxAdmin.service.js
// owns every rule (visibility, retry eligibility, message-state validation).
const createInternalOutboxController = ({ services }) => {
    const idParam = (req) => {
        const parsed = parseBigIntId(req.params.id);
        if (!parsed.ok) throw AppError.notFound("Outbox entry not found");
        return parsed.value;
    };

    const list = async (req, res) => {
        const { page, limit, status } = req.query;
        const data = await services.outboxAdmin.list({
            tenantId: req.internalContext.tenantId,
            organizationId: req.internalContext.organizationId,
            page,
            limit,
            filters: { status },
        });
        return res.status(200).json({ success: true, data });
    };

    const getById = async (req, res) => {
        const data = await services.outboxAdmin.getById({ id: idParam(req), tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    const retry = async (req, res) => {
        const data = await services.outboxAdmin.retry({ id: idParam(req), tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    return { list, getById, retry };
};

module.exports = { createInternalOutboxController };
