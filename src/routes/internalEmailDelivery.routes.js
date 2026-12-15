const express = require("express");
const { createInternalEmailController } = require("../controllers/internalEmail.controller");
const { validateQuery } = require("../middleware/validate.middleware");
const { summaryQuerySchema } = require("../validators/deliveryAdminRequest");
const { asyncHandler } = require("../utils/asyncHandler");

// Mounted at /internal/email-delivery (spec §2's optional
// "GET /internal/email-delivery/summary", a separate top-level path from
// /internal/emails). Reuses internalEmail.controller.js's getSummary --
// no new controller module needed for one route.
const createInternalEmailDeliveryRoutes = ({ services }) => {
    const router = express.Router();
    const controller = createInternalEmailController({ services });

    router.get("/summary", validateQuery(summaryQuerySchema), asyncHandler(controller.getSummary));

    return router;
};

module.exports = { createInternalEmailDeliveryRoutes };
