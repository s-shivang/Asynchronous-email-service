const { AppError } = require("../errors/AppError");
const { parseBigIntId } = require("../validators/internalHeaders");

// Thin handlers: scope comes from req.internalContext, suppression.service.js
// owns every rule (idempotent create, release-not-delete).
const createInternalSuppressionController = ({ services }) => {
    const idParam = (req) => {
        const parsed = parseBigIntId(req.params.id);
        if (!parsed.ok) throw AppError.notFound("Suppression not found");
        return parsed.value;
    };

    const list = async (req, res) => {
        const { page, limit, reason, source, active, search, created_from: createdFrom, created_to: createdTo } = req.query;
        const data = await services.suppression.list({
            tenantId: req.internalContext.tenantId,
            organizationId: req.internalContext.organizationId,
            page,
            limit,
            filters: { reason, source, active, search, createdFrom, createdTo },
        });
        return res.status(200).json({ success: true, data });
    };

    const create = async (req, res) => {
        const data = await services.suppression.createManual({ scope: req.internalContext, body: req.body });
        return res.status(201).json({ success: true, data });
    };

    const getById = async (req, res) => {
        const data = await services.suppression.getById({ id: idParam(req), tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    const release = async (req, res) => {
        const data = await services.suppression.release({ id: idParam(req), scope: req.internalContext, body: req.body });
        return res.status(200).json({ success: true, data });
    };

    return { list, create, getById, release };
};

module.exports = { createInternalSuppressionController };
