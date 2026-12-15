const { AppError } = require("../errors/AppError");
const { parseBigIntId } = require("../validators/internalHeaders");

// Thin handlers: scope comes from req.internalContext (never body/query),
// bodies are already validated, providerConfig.service.js owns every
// business rule (encryption, scoping, defaulting, connection testing).
const createInternalProviderController = ({ services }) => {
    const idParam = (req) => {
        const parsed = parseBigIntId(req.params.id);
        if (!parsed.ok) throw AppError.notFound("Provider config not found");
        return parsed.value;
    };

    const create = async (req, res) => {
        const data = await services.providerConfig.create({ scope: req.internalContext, body: req.body });
        return res.status(201).json({ success: true, data });
    };

    const list = async (req, res) => {
        const data = await services.providerConfig.list({ tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    const catalog = async (req, res) => {
        const data = await services.providerConfig.listCatalog();
        return res.status(200).json({ success: true, data });
    };

    const getById = async (req, res) => {
        const data = await services.providerConfig.getById({ id: idParam(req), tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    const update = async (req, res) => {
        const data = await services.providerConfig.update({ id: idParam(req), scope: req.internalContext, body: req.body });
        return res.status(200).json({ success: true, data });
    };

    const testConnection = async (req, res) => {
        const data = await services.providerConfig.testConnection({ id: idParam(req), tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    const archive = async (req, res) => {
        const data = await services.providerConfig.archive({ id: idParam(req), tenantId: req.internalContext.tenantId, organizationId: req.internalContext.organizationId });
        return res.status(200).json({ success: true, data });
    };

    const setWebhookSecret = async (req, res) => {
        const data = await services.providerConfig.setWebhookSecret({
            id: idParam(req),
            tenantId: req.internalContext.tenantId,
            organizationId: req.internalContext.organizationId,
            // Workstream 4: optional -- a real provider (Resend/SendGrid)
            // issues its OWN webhook signing secret, which an operator
            // pastes in here rather than us generating one (see
            // providerConfig.service.js#setWebhookSecret's doc comment).
            plaintext: req.body?.webhook_secret,
        });
        return res.status(200).json({ success: true, data });
    };

    return { create, list, catalog, getById, update, testConnection, archive, setWebhookSecret };
};

module.exports = { createInternalProviderController };
