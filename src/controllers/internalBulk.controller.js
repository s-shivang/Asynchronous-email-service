// Thin handlers: scope comes from req.internalContext (never body/query),
// bodies are already validated, bulkJob.service.js owns every business
// rule. Mirrors internalProvider.controller.js's own shape.
const { AppError } = require("../errors/AppError");
const { parseBigIntId } = require("../validators/internalHeaders");

const createInternalBulkController = ({ services }) => {
    const idParam = (req) => {
        const parsed = parseBigIntId(req.params.id);
        if (!parsed.ok) throw AppError.notFound("Bulk job not found");
        return parsed.value;
    };

    const create = async (req, res) => {
        const data = await services.bulkJob.create({ scope: req.internalContext, body: req.body });
        return res.status(201).json({ success: true, data });
    };

    const list = async (req, res) => {
        const data = await services.bulkJob.list({ tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId, page: req.query.page, limit: req.query.limit });
        return res.status(200).json({ success: true, data });
    };

    const getById = async (req, res) => {
        const data = await services.bulkJob.getById({ id: idParam(req), tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    const addRecipients = async (req, res) => {
        const data = await services.bulkJob.addRecipients({ id: idParam(req), scope: req.internalContext, recipients: req.body.recipients });
        return res.status(200).json({ success: true, data });
    };

    const finalize = async (req, res) => {
        const data = await services.bulkJob.finalize({ id: idParam(req), scope: req.internalContext });
        return res.status(200).json({ success: true, data });
    };

    const cancel = async (req, res) => {
        const data = await services.bulkJob.cancel({ id: idParam(req), scope: req.internalContext });
        return res.status(200).json({ success: true, data });
    };

    return { create, list, getById, addRecipients, finalize, cancel };
};

module.exports = { createInternalBulkController };
