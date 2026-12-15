const express = require("express");
const { createInternalOutboxController } = require("../controllers/internalOutbox.controller");
const { validateQuery } = require("../middleware/validate.middleware");
const { buildOutboxListQuerySchema } = require("../validators/outboxAdminRequest");
const { asyncHandler } = require("../utils/asyncHandler");

// Mounted under /internal/outbox AFTER internalAuth -> trustedScope ->
// express.json (see app.js), same convention as every other /internal/*
// route family. Phase 13: closes the "PUBLISH_FAILED has no recovery path"
// gap -- retry is POST-only state work (never a delete), same shape as
// /internal/dlq/:id/redrive.
const createInternalOutboxRoutes = ({ env, services }) => {
    const router = express.Router();
    const controller = createInternalOutboxController({ services });
    const listQuerySchema = buildOutboxListQuerySchema({ maxLimit: env.EMAIL_ADMIN_LIST_MAX_LIMIT });

    router.get("/", validateQuery(listQuerySchema), asyncHandler(controller.list));
    router.get("/:id", asyncHandler(controller.getById));
    router.post("/:id/retry", asyncHandler(controller.retry));

    return router;
};

module.exports = { createInternalOutboxRoutes };
