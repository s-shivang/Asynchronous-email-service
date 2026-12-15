const express = require("express");
const { createInternalBulkController } = require("../controllers/internalBulk.controller");
const { validateBody, validateQuery } = require("../middleware/validate.middleware");
const { createBulkJobSchema, buildAddRecipientsSchema, listBulkJobsQuerySchema } = require("../validators/bulkRequest");
const { asyncHandler } = require("../utils/asyncHandler");

// Mounted under /internal/bulk-jobs, bff-only (see app.js) -- a bulk
// campaign is an admin/UI-driven action, never something Notification
// Service's per-event handoff flow needs (same reasoning
// internalEmail.routes.js documents for its own bff-only routes).
const createInternalBulkRoutes = ({ env, services }) => {
    const router = express.Router();
    const controller = createInternalBulkController({ services });
    const addRecipientsSchema = buildAddRecipientsSchema(env);

    router.post("/", validateBody(createBulkJobSchema), asyncHandler(controller.create));
    router.get("/", validateQuery(listBulkJobsQuerySchema), asyncHandler(controller.list));
    router.get("/:id", asyncHandler(controller.getById));
    router.post("/:id/recipients", validateBody(addRecipientsSchema), asyncHandler(controller.addRecipients));
    router.post("/:id/finalize", asyncHandler(controller.finalize));
    router.post("/:id/cancel", asyncHandler(controller.cancel));

    return router;
};

module.exports = { createInternalBulkRoutes };
