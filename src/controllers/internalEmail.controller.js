const { AppError } = require("../errors/AppError");
const { parseBigIntId } = require("../validators/internalHeaders");

// Thin handlers: scope comes from req.internalContext (never body/query),
// bodies are already validated, services own every business rule.
const createInternalEmailController = ({ services }) => {
    const idParam = (req) => {
        const parsed = parseBigIntId(req.params.id);
        // A malformed id is a scoped miss, not a validation hint about id shapes.
        if (!parsed.ok) throw AppError.notFound("Email not found");
        return parsed.value;
    };

    const accept = async (req, res) => {
        const { emailId, status, replayed } = await services.acceptance.accept({
            scope: req.internalContext,
            body: req.body,
            requestId: req.requestId,
        });
        if (replayed) res.setHeader("Idempotent-Replay", "true");
        return res.status(replayed ? 200 : 202).json({ success: true, data: { email_id: emailId, status } });
    };

    const getById = async (req, res) => {
        const data = await services.query.getInScope({
            id: idParam(req),
            tenantId: req.internalContext.tenantId,
            organizationId: req.internalContext.organizationId,
        });
        return res.status(200).json({ success: true, data });
    };

    // req.query is already validated/coerced by validateQuery(buildMessageListQuerySchema)
    // -- page/limit are numbers, every other key present is a known, safe filter.
    const list = async (req, res) => {
        const { page, limit, status, priority, content_mode: contentMode, event_code: eventCode, template_code: templateCode, provider_config_id: providerConfigId, sender_identity_id: senderIdentityId, recipient, created_from: createdFrom, created_to: createdTo, request_id: requestId, idempotency_key: idempotencyKey } = req.query;
        const data = await services.query.listInScope({
            tenantId: req.internalContext.tenantId,
            organizationId: req.internalContext.organizationId,
            page,
            limit,
            filters: {
                status,
                priority,
                contentMode,
                eventCode,
                templateCode,
                providerConfigId,
                senderIdentityId,
                recipientNormalizedEmail: recipient,
                createdFrom,
                createdTo,
                requestId,
                idempotencyKey,
            },
        });
        return res.status(200).json({ success: true, data });
    };

    const getAttempts = async (req, res) => {
        const data = await services.query.getAttemptsInScope({
            id: idParam(req),
            tenantId: req.internalContext.tenantId,
            organizationId: req.internalContext.organizationId,
        });
        return res.status(200).json({ success: true, data: { items: data } });
    };

    const getTransitions = async (req, res) => {
        const data = await services.query.getTransitionsInScope({
            id: idParam(req),
            tenantId: req.internalContext.tenantId,
            organizationId: req.internalContext.organizationId,
        });
        return res.status(200).json({ success: true, data: { items: data } });
    };

    const cancel = async (req, res) => {
        const result = await services.cancellation.cancel({
            id: idParam(req),
            scope: req.internalContext,
            requestId: req.requestId,
            reason: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 100) : undefined,
        });
        return res.status(200).json({
            success: true,
            message: result.alreadyCancelled ? "Email was already cancelled" : "Email cancelled",
            data: { email_id: result.emailId, status: result.status, already_cancelled: result.alreadyCancelled },
        });
    };

    const getSummary = async (req, res) => {
        const data = await services.query.getSummaryInScope({
            tenantId: req.internalContext.tenantId,
            organizationId: req.internalContext.organizationId,
            createdFrom: req.query.from,
            createdTo: req.query.to,
        });
        return res.status(200).json({ success: true, data });
    };

    return { accept, getById, cancel, list, getAttempts, getTransitions, getSummary };
};

module.exports = { createInternalEmailController };
