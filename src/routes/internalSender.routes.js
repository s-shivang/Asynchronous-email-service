const express = require("express");
const { createInternalSenderController } = require("../controllers/internalSender.controller");
const { validateBody } = require("../middleware/validate.middleware");
const { createSenderIdentitySchema, updateSenderIdentitySchema } = require("../validators/senderRequest");
const { asyncHandler } = require("../utils/asyncHandler");

// Mounted under /internal/senders (see app.js). Internal/service-scope
// only -- no BFF exposure in Phase 4 (spec §67).
const createInternalSenderRoutes = ({ services }) => {
    const router = express.Router();
    const controller = createInternalSenderController({ services });

    router.post("/", validateBody(createSenderIdentitySchema), asyncHandler(controller.create));
    router.get("/", asyncHandler(controller.list));
    router.get("/:id", asyncHandler(controller.getById));
    router.patch("/:id", validateBody(updateSenderIdentitySchema), asyncHandler(controller.update));
    router.post("/:id/archive", asyncHandler(controller.archive));

    return router;
};

module.exports = { createInternalSenderRoutes };
