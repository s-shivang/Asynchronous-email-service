const express = require("express");
const { createInternalTemplateController } = require("../controllers/internalTemplate.controller");
const { validateBody, validateQuery, requireIdempotencyKey } = require("../middleware/validate.middleware");
const {
    createTemplateSchema,
    updateTemplateSchema,
    previewSchema,
    testSendSchema,
    listQuerySchema,
} = require("../validators/templateRequest");
const { asyncHandler } = require("../utils/asyncHandler");

const createInternalTemplateRoutes = ({ env, services }) => {
    const router = express.Router();
    const controller = createInternalTemplateController({ services });
    const listSchema = listQuerySchema({ defaultLimit: env.EMAIL_TEMPLATE_LIST_DEFAULT_LIMIT, maxLimit: env.EMAIL_TEMPLATE_LIST_MAX_LIMIT });

    router.post("/", validateBody(createTemplateSchema), asyncHandler(controller.create));
    router.get("/", validateQuery(listSchema), asyncHandler(controller.list));
    router.get("/:id", asyncHandler(controller.getById));
    router.patch("/:id", validateBody(updateTemplateSchema), asyncHandler(controller.update));
    router.delete("/:id", asyncHandler(controller.remove));
    router.post("/:id/archive", asyncHandler(controller.archive));

    router.post("/:id/preview", validateBody(previewSchema), asyncHandler(controller.preview));
    router.post("/:id/test-send", requireIdempotencyKey(), validateBody(testSendSchema), asyncHandler(controller.testSend));

    return router;
};

module.exports = { createInternalTemplateRoutes };
