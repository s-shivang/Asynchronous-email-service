const express = require("express");
const { createWebhookIngestionController } = require("../controllers/webhookIngestion.controller");
const { asyncHandler } = require("../utils/asyncHandler");

/**
 * Public webhook ingress: POST /webhooks/providers/:providerCode/:providerConfigId
 * (spec §4). Mounted in app.js OUTSIDE the /internal auth chain and BEFORE
 * the global express.json() -- this route owns its own raw() body parser so
 * signature verification (webhookIngestion.service.js) always sees the exact
 * bytes the provider sent, never a re-serialized JSON.parse() round-trip.
 * No trustedScope, no internalAuth: ownership/auth for this route is
 * entirely the provider config lookup + HMAC verification inside the service.
 *
 * @param {{ env: object, webhookIngestionService: object }} deps
 */
const createWebhookIngestionRoutes = ({ env, webhookIngestionService }) => {
    const router = express.Router();
    const controller = createWebhookIngestionController({ webhookIngestionService });

    router.post(
        "/providers/:providerCode/:providerConfigId",
        express.raw({ type: () => true, limit: env.EMAIL_WEBHOOK_MAX_PAYLOAD_BYTES }),
        asyncHandler(controller.receive)
    );

    return router;
};

module.exports = { createWebhookIngestionRoutes };
