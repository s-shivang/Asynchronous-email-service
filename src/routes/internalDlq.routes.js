const express = require("express");
const { createInternalDlqController } = require("../controllers/internalDlq.controller");
const { validateQuery } = require("../middleware/validate.middleware");
const { buildDlqListQuerySchema } = require("../validators/deliveryAdminRequest");
const { asyncHandler } = require("../utils/asyncHandler");

// Mounted under /internal/dlq AFTER internalAuth -> trustedScope -> express.json
// (see app.js). Redrive is POST-only state work; there is deliberately no
// DELETE (spec §24: "do not implement arbitrary delete").
const createInternalDlqRoutes = ({ env, services }) => {
    const router = express.Router();
    const controller = createInternalDlqController({ services });
    const listQuerySchema = buildDlqListQuerySchema({ maxLimit: env.EMAIL_ADMIN_LIST_MAX_LIMIT });

    router.get("/", validateQuery(listQuerySchema), asyncHandler(controller.list));
    router.get("/:id", asyncHandler(controller.getById));
    router.post("/:id/redrive", asyncHandler(controller.redrive));

    return router;
};

module.exports = { createInternalDlqRoutes };
