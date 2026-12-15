const { AppError } = require("../errors/AppError");
const { parseBigIntId } = require("../validators/internalHeaders");

// Thin handlers: scope comes from req.internalContext, webhookEventAdmin.service.js
// owns every rule (visibility, reprocess eligibility).
const createInternalWebhookEventController = ({ services }) => {
    const idParam = (req) => {
        const parsed = parseBigIntId(req.params.id);
        if (!parsed.ok) throw AppError.notFound("Webhook event not found");
        return parsed.value;
    };

    const list = async (req, res) => {
        const { page, limit, provider_code: providerCode, normalized_type: normalizedType, processing_status: processingStatus, email_id: emailId, recipient_email: recipientEmail, received_from: receivedFrom, received_to: receivedTo } = req.query;
        const data = await services.webhookEventAdmin.list({
            tenantId: req.internalContext.tenantId,
            organizationId: req.internalContext.organizationId,
            page,
            limit,
            filters: { providerCode, normalizedType, processingStatus, emailId, recipientEmail, receivedFrom, receivedTo },
        });
        return res.status(200).json({ success: true, data });
    };

    const getById = async (req, res) => {
        const data = await services.webhookEventAdmin.getById({ id: idParam(req), tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    const reprocess = async (req, res) => {
        const data = await services.webhookEventAdmin.reprocess({ id: idParam(req), tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    return { list, getById, reprocess };
};

module.exports = { createInternalWebhookEventController };
