const express = require("express");
const { createInternalEmailController } = require("../controllers/internalEmail.controller");
const { validateBody, validateQuery, requireIdempotencyKey } = require("../middleware/validate.middleware");
const { requireCaller } = require("../middleware/requireCaller.middleware");
const { buildSendEmailSchema } = require("../validators/emailRequest");
const { buildMessageListQuerySchema } = require("../validators/deliveryAdminRequest");
const { asyncHandler } = require("../utils/asyncHandler");
const { z } = require("zod");

// Mounted under /internal/emails AFTER internalAuth -> trustedScope -> express.json
// (see app.js), so every handler here runs with a verified caller and scope.
// GET / (list) is distinct from GET /:id (Express matches the exact root
// path vs. a one-segment path separately, so no route-ordering trick is
// needed here); /:id/attempts and /:id/transitions likewise never collide
// with /:id since they carry an extra path segment /:id alone can't match.
//
// Phase 13 hardening: this is the ONE route family more than one internal
// caller may reach. `notification-service` was originally granted ONLY
// `POST /` (send) -- the single operation its Phase 11 code path used at the
// time. `GET /:id` was deliberately left bff-only with an explicit note: "If
// Notification Service genuinely grows a need for status lookup ... later,
// that's a one-line addition here, made deliberately when the real caller
// exists". That real caller now exists -- Notification Service's
// emailOutcomeSync.service.js polls this route to learn
// DELIVERED/BOUNCED/COMPLAINED/etc. after a successful handoff (its own
// delivery-feedback sync; see notification-service's
// docs/phase-11-notification-email-handoff.md "Delivery-feedback
// synchronization" section, now revisited with a real consumer).
// list/attempts/transitions/cancel remain bff-only: an admin/UI surface, not
// something the sync job needs -- it only ever reads one email's current
// status by id, scoped to that email's own tenant/org (the same scope
// POST / already trusted it with).
const createInternalEmailRoutes = ({ env, services }) => {
    const router = express.Router();
    const controller = createInternalEmailController({ services });
    const sendSchema = buildSendEmailSchema(env);
    const cancelSchema = z.object({ reason: z.string().trim().max(100).optional() }).strict();
    const listQuerySchema = buildMessageListQuerySchema({ maxLimit: env.EMAIL_ADMIN_LIST_MAX_LIMIT });

    router.post("/", requireCaller("bff", "notification-service"), requireIdempotencyKey(), validateBody(sendSchema), asyncHandler(controller.accept));
    router.get("/", requireCaller("bff"), validateQuery(listQuerySchema), asyncHandler(controller.list));
    router.get("/:id", requireCaller("bff", "notification-service"), asyncHandler(controller.getById));
    router.get("/:id/attempts", requireCaller("bff"), asyncHandler(controller.getAttempts));
    router.get("/:id/transitions", requireCaller("bff"), asyncHandler(controller.getTransitions));
    router.post(
        "/:id/cancel",
        requireCaller("bff"),
        (req, res, next) => {
            // Cancel takes an optional { reason }; an absent body is fine.
            if (req.body === undefined || (typeof req.body === "object" && req.body !== null && !Object.keys(req.body).length)) req.body = {};
            next();
        },
        validateBody(cancelSchema),
        asyncHandler(controller.cancel)
    );

    return router;
};

module.exports = { createInternalEmailRoutes };
