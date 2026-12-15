const express = require("express");
const { createInternalAttachmentController } = require("../controllers/internalAttachment.controller");
const { asyncHandler } = require("../utils/asyncHandler");

// Phase 14 (attachments, spec 1.4): retention-awareness read for the
// document/storage service to consult before deleting an object. bff-only
// for now -- there is no document-service caller identity yet (no
// speculative grant; see requireCaller.middleware.js's doc comment). When a
// real document-service integration exists, it gets its own token and its
// own explicit requireCaller() grant here, same as notification-service's
// one-route grant on /internal/emails.
const createInternalAttachmentRoutes = ({ services }) => {
    const router = express.Router();
    const controller = createInternalAttachmentController({ services });

    router.get("/:storageObjectId/status", asyncHandler(controller.getRetentionStatus));

    return router;
};

module.exports = { createInternalAttachmentRoutes };
