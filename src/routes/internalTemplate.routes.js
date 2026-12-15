const express = require("express");
const { createInternalTemplateController } = require("../controllers/internalTemplate.controller");
const { validateBody, validateQuery, requireIdempotencyKey } = require("../middleware/validate.middleware");
const {
    createTemplateSchema,
    updateTemplateSchema,
    createVersionSchema,
    updateVersionSchema,
    previewSchema,
    rollbackSchema,
    testSendSchema,
    listQuerySchema,
} = require("../validators/templateRequest");
const { asyncHandler } = require("../utils/asyncHandler");

// Mounted under /internal/templates AFTER internalAuth -> trustedScope ->
// express.json (see app.js), same convention as every other /internal/*
// route family. test-send is the one route here that mutates
// email_messages/outbox, so it requires Idempotency-Key exactly like
// POST /internal/emails (spec §16 header contract, "send/bulk/redrive").
const createInternalTemplateRoutes = ({ env, services }) => {
    const router = express.Router();
    const controller = createInternalTemplateController({ services });
    const listSchema = listQuerySchema({ defaultLimit: env.EMAIL_TEMPLATE_LIST_DEFAULT_LIMIT, maxLimit: env.EMAIL_TEMPLATE_LIST_MAX_LIMIT });

    router.post("/", validateBody(createTemplateSchema), asyncHandler(controller.create));
    router.get("/", validateQuery(listSchema), asyncHandler(controller.list));
    router.get("/:id", asyncHandler(controller.getById));
    router.patch("/:id", validateBody(updateTemplateSchema), asyncHandler(controller.update));
    router.post("/:id/archive", asyncHandler(controller.archive));

    router.get("/:id/versions", asyncHandler(controller.listVersions));
    router.get("/:id/versions/:versionId", asyncHandler(controller.getVersion));
    router.post("/:id/versions", validateBody(createVersionSchema), asyncHandler(controller.createVersion));
    router.patch("/:id/versions/:versionId", validateBody(updateVersionSchema), asyncHandler(controller.updateVersion));

    router.post("/:id/preview", validateBody(previewSchema), asyncHandler(controller.preview));
    router.post("/:id/publish", asyncHandler(controller.publish));
    router.post("/:id/rollback", validateBody(rollbackSchema), asyncHandler(controller.rollback));
    router.post("/:id/test-send", requireIdempotencyKey(), validateBody(testSendSchema), asyncHandler(controller.testSend));

    return router;
};

module.exports = { createInternalTemplateRoutes };
