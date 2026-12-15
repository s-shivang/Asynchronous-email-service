// Thin handler: scope comes from req.internalContext (platformScope
// middleware, never the body), body is already validated, the service owns
// every business rule -- same discipline as internalEmail.controller.js.
const createInternalPlatformEmailController = ({ services }) => {
    const accept = async (req, res) => {
        const { emailId, status, replayed } = await services.platformAcceptance.accept({
            scope: req.internalContext,
            body: req.body,
            requestId: req.requestId,
        });
        if (replayed) res.setHeader("Idempotent-Replay", "true");
        return res.status(replayed ? 200 : 202).json({ success: true, data: { email_id: emailId, status } });
    };

    return { accept };
};

module.exports = { createInternalPlatformEmailController };
