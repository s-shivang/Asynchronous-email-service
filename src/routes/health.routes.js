const express = require("express");
const { createHealthController } = require("../controllers/health.controller");

// Unauthenticated probes (k8s/PM2 style). No tenant scope, no token.
const createHealthRoutes = ({ env, readiness }) => {
    const router = express.Router();
    const controller = createHealthController({ env, readiness });

    router.get("/health", controller.getHealth);
    router.get("/ready", controller.getReady);

    return router;
};

module.exports = { createHealthRoutes };
