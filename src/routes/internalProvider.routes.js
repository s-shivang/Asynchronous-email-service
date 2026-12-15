const express = require("express");
const { createInternalProviderController } = require("../controllers/internalProvider.controller");
const { validateBody } = require("../middleware/validate.middleware");
const { createProviderConfigSchema, updateProviderConfigSchema, setWebhookSecretSchema } = require("../validators/providerRequest");
const { asyncHandler } = require("../utils/asyncHandler");

// Mounted under /internal/providers AFTER internalAuth -> trustedScope ->
// express.json (see app.js). Internal/service-scope only -- no BFF exposure
// in Phase 4 (spec §67).
const createInternalProviderRoutes = ({ services }) => {
    const router = express.Router();
    const controller = createInternalProviderController({ services });

    router.post("/", validateBody(createProviderConfigSchema), asyncHandler(controller.create));
    router.get("/", asyncHandler(controller.list));
    // Workstream 4: must come BEFORE "/:id" -- otherwise express would match
    // "catalog" as an :id value and this route would never be reached.
    router.get("/catalog", asyncHandler(controller.catalog));
    router.get("/:id", asyncHandler(controller.getById));
    router.patch("/:id", validateBody(updateProviderConfigSchema), asyncHandler(controller.update));
    router.post("/:id/test", asyncHandler(controller.testConnection));
    router.post("/:id/archive", asyncHandler(controller.archive));
    // Phase 10 (spec §54): (re)issue this config's webhook signing secret.
    // The plaintext is returned in this response ONLY -- never persisted or
    // retrievable again afterward.
    router.post("/:id/webhook-secret", validateBody(setWebhookSecretSchema), asyncHandler(controller.setWebhookSecret));

    return router;
};

module.exports = { createInternalProviderRoutes };
