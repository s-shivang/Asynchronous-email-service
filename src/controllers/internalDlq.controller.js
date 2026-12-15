const { AppError } = require("../errors/AppError");
const { parseBigIntId } = require("../validators/internalHeaders");

// Thin handlers: scope comes from req.internalContext, filters/pagination
// are already validated, dlqAdmin.service.js owns every business rule
// (redrive eligibility, transaction shape, concurrency guard).
const createInternalDlqController = ({ services }) => {
    const idParam = (req) => {
        const parsed = parseBigIntId(req.params.id);
        if (!parsed.ok) throw AppError.notFound("DLQ entry not found");
        return parsed.value;
    };

    const list = async (req, res) => {
        const { page, limit, status, error_class: errorClass, error_code: errorCode, source_queue: sourceQueue, created_from: createdFrom, created_to: createdTo } = req.query;
        const data = await services.dlqAdmin.listInScope({
            tenantId: req.internalContext.tenantId,
            organizationId: req.internalContext.organizationId,
            page,
            limit,
            filters: { status, errorClass, errorCode, sourceQueue, createdFrom, createdTo },
        });
        return res.status(200).json({ success: true, data });
    };

    const getById = async (req, res) => {
        const data = await services.dlqAdmin.getDetailInScope({
            id: idParam(req),
            tenantId: req.internalContext.tenantId,
            organizationId: req.internalContext.organizationId,
        });
        return res.status(200).json({ success: true, data });
    };

    const redrive = async (req, res) => {
        const data = await services.dlqAdmin.redriveInScope({
            id: idParam(req),
            tenantId: req.internalContext.tenantId,
            organizationId: req.internalContext.organizationId,
            userId: req.internalContext.userId,
            actorType: req.internalContext.actorType,
            requestId: req.requestId,
        });
        return res.status(200).json({ success: true, data });
    };

    return { list, getById, redrive };
};

module.exports = { createInternalDlqController };
