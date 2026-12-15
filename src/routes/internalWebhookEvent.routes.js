const express = require("express");
const { createInternalWebhookEventController } = require("../controllers/internalWebhookEvent.controller");
const { validateQuery } = require("../middleware/validate.middleware");
const { buildWebhookEventListQuerySchema } = require("../validators/webhookEventAdminRequest");
const { asyncHandler } = require("../utils/asyncHandler");

// Mounted under /internal/webhook-events AFTER internalAuth -> trustedScope
// -> express.json (see app.js). Read-only visibility + manual reprocess
// (spec §34-36) -- there is no create/delete, events only ever originate
// from the public webhook ingress.
const createInternalWebhookEventRoutes = ({ env, services }) => {
    const router = express.Router();
    const controller = createInternalWebhookEventController({ services });
    const listQuerySchema = buildWebhookEventListQuerySchema({ maxLimit: env.EMAIL_ADMIN_LIST_MAX_LIMIT });

    router.get("/", validateQuery(listQuerySchema), asyncHandler(controller.list));
    router.get("/:id", asyncHandler(controller.getById));
    router.post("/:id/reprocess", asyncHandler(controller.reprocess));

    return router;
};

module.exports = { createInternalWebhookEventRoutes };
