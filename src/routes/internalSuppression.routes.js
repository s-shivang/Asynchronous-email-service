const express = require("express");
const { createInternalSuppressionController } = require("../controllers/internalSuppression.controller");
const { validateBody, validateQuery } = require("../middleware/validate.middleware");
const { buildSuppressionListQuerySchema, createSuppressionSchema } = require("../validators/suppressionRequest");
const { asyncHandler } = require("../utils/asyncHandler");

// Mounted under /internal/suppressions AFTER internalAuth -> trustedScope ->
// express.json (see app.js). Release is POST-only state work (spec §38: not
// a delete) -- its body is optional (an omitted release_reason is valid),
// so it is deliberately not run through validateBody the way create is.
const createInternalSuppressionRoutes = ({ env, services }) => {
    const router = express.Router();
    const controller = createInternalSuppressionController({ services });
    const listQuerySchema = buildSuppressionListQuerySchema({ maxLimit: env.EMAIL_ADMIN_LIST_MAX_LIMIT });

    router.get("/", validateQuery(listQuerySchema), asyncHandler(controller.list));
    router.post("/", validateBody(createSuppressionSchema), asyncHandler(controller.create));
    router.get("/:id", asyncHandler(controller.getById));
    router.post("/:id/release", asyncHandler(controller.release));

    return router;
};

module.exports = { createInternalSuppressionRoutes };
