const express = require("express");
const { requireCaller } = require("../middleware/requireCaller.middleware");

// Phase 1 carries a single diagnostic route under the protected /internal
// prefix so the auth -> scope -> handler chain is exercised end to end (and
// so the BFF can verify header plumbing in Phase 5). It reads nothing and
// writes nothing (dev/test only -- app.js never mounts this in production).
// POST /internal/emails arrives in Phase 2.
//
// Phase 13 hardening: any authenticated internal caller reading back its OWN
// resolved context is a deliberate, harmless design (there's nothing here a
// caller couldn't already see about itself) -- but it must be an EXPLICIT
// declaration, not a route that's open by omission. requireCaller() naming
// every current caller makes that decision auditable and means a FUTURE
// caller (e.g. an identity-service platform-send token) does not
// automatically inherit access here either -- it would need its own
// deliberate addition to this list, same as any other route.
const createInternalRoutes = () => {
    const router = express.Router();

    router.get("/context", requireCaller("bff", "notification-service"), (req, res) => {
        res.status(200).json({ success: true, data: req.internalContext });
    });

    return router;
};

module.exports = { createInternalRoutes };
