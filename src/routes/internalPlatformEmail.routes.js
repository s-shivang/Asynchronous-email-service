const express = require("express");
const { createInternalPlatformEmailController } = require("../controllers/internalPlatformEmail.controller");
const { validateBody, requireIdempotencyKey } = require("../middleware/validate.middleware");
const { buildPlatformSendEmailSchema } = require("../validators/platformEmailRequest");
const { asyncHandler } = require("../utils/asyncHandler");

/**
 * POST /internal/platform/emails -- the ONE operation identity-service is
 * granted (see app.js's requireCaller("identity-service") on this mount,
 * and requireCaller.middleware.js's doc comment on why capability grants
 * are never speculative). identity-service gets NOTHING else: no
 * provider.manage, no template.manage, no DLQ, no outbox, no tenant send,
 * no suppression admin -- those all stay bff-only, exactly as before this
 * endpoint existed.
 */
const createInternalPlatformEmailRoutes = ({ env, services }) => {
    const router = express.Router();
    const controller = createInternalPlatformEmailController({ services });
    const sendSchema = buildPlatformSendEmailSchema(env);

    router.post("/", requireIdempotencyKey(), validateBody(sendSchema), asyncHandler(controller.accept));

    return router;
};

module.exports = { createInternalPlatformEmailRoutes };
