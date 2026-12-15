const express = require("express");
const { createInternalLayoutController } = require("../controllers/internalLayout.controller");
const { validateBody } = require("../middleware/validate.middleware");
const { createLayoutSchema, updateLayoutSchema } = require("../validators/layoutRequest");
const { asyncHandler } = require("../utils/asyncHandler");

const createInternalLayoutRoutes = ({ services }) => {
    const router = express.Router();
    const controller = createInternalLayoutController({ services });

    router.post("/", validateBody(createLayoutSchema), asyncHandler(controller.create));
    router.get("/", asyncHandler(controller.list));
    router.get("/:id", asyncHandler(controller.getById));
    router.patch("/:id", validateBody(updateLayoutSchema), asyncHandler(controller.update));
    router.post("/:id/archive", asyncHandler(controller.archive));

    return router;
};

module.exports = { createInternalLayoutRoutes };
