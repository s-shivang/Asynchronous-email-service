const express = require("express");
const helmet = require("helmet");
const { requestId } = require("./middleware/requestId.middleware");
const { requestContext } = require("./middleware/requestContext.middleware");
const { createInternalAuth } = require("./middleware/internalAuth.middleware");
const { trustedScope } = require("./middleware/trustedScope.middleware");
const { requireCaller } = require("./middleware/requireCaller.middleware");
const { notFound } = require("./middleware/notFound.middleware");
const { errorHandler } = require("./middleware/errorHandler.middleware");
const { createHealthRoutes } = require("./routes/health.routes");
const { createInternalRoutes } = require("./routes/internal.routes");
const { createInternalEmailRoutes } = require("./routes/internalEmail.routes");
const { createInternalEmailDeliveryRoutes } = require("./routes/internalEmailDelivery.routes");
const { createInternalDlqRoutes } = require("./routes/internalDlq.routes");
const { createInternalOutboxRoutes } = require("./routes/internalOutbox.routes");
const { createInternalBulkRoutes } = require("./routes/internalBulk.routes");
const { createInternalTemplateRoutes } = require("./routes/internalTemplate.routes");
const { createEmailServices } = require("./services");

/**
 * Express application factory (no listen()). Middleware order is the
 * security contract:
 *   requestId -> access log -> probes (public)
 *   -> /internal: static token -> trusted scope -> JSON body -> validation -> routes
 *   -> 404 -> error envelope
 * Internal-only service: no CORS. Browser traffic never reaches it directly.
 *
 * @param {{ env: object, logger: object, readiness: object, db?: object, services?: object, redisClient?: object|null }} deps
 *   db          PostgreSQL access (createDatabase); required unless `services` is injected
 *   services    { acceptance, query, cancellation } -- injectable for tests
 *   redisClient raw ioredis client, passed through to createEmailServices for the Phase 13
 *               tenant admission rate limiter ONLY; ignored when `services` is injected directly.
 */
const createApp = ({ env, logger, readiness, db, services, redisClient }) => {
    const emailServices = services || (db ? createEmailServices({ env, logger, db, redisClient }) : null);
    const app = express();

    app.disable("x-powered-by");
    app.set("etag", false);
    app.set("trust proxy", false);
    app.use(helmet());

    app.use(requestId());
    app.use(requestContext({ logger }));

    app.use(createHealthRoutes({ env, readiness }));

    // Authentication strictly precedes scope parsing and body parsing: an
    // unauthenticated caller learns nothing about header rules or JSON limits.
    app.use("/internal", createInternalAuth({ env }), trustedScope({ requireScope: true }));
    app.use(express.json({ limit: env.HTTP_BODY_LIMIT, strict: true, type: "application/json" }));
    // Diagnostic context echo: non-production only (docs/phase-2 §/internal/context).
    if (env.NODE_ENV !== "production") {
        app.use("/internal", createInternalRoutes());
    }
    if (emailServices) {
        // Every /internal/* route family is restricted to the trusted BFF caller
        // (`bff` token) and scoped via X-Tenant-Id and X-Organization-Id.
        app.use("/internal/emails", createInternalEmailRoutes({ env, services: emailServices }));
        app.use("/internal/dlq", requireCaller("bff"), createInternalDlqRoutes({ env, services: emailServices }));
        app.use("/internal/outbox", requireCaller("bff"), createInternalOutboxRoutes({ env, services: emailServices }));
        app.use("/internal/email-delivery", requireCaller("bff"), createInternalEmailDeliveryRoutes({ services: emailServices }));
        app.use("/internal/templates", requireCaller("bff"), createInternalTemplateRoutes({ env, services: emailServices }));
        // Bulk jobs are managed through /internal/bulk-jobs and never via single-send /internal/emails.
        app.use("/internal/bulk-jobs", requireCaller("bff"), createInternalBulkRoutes({ env, services: emailServices }));
    }

    app.use(notFound());
    app.use(errorHandler({ logger }));

    return app;
};

module.exports = { createApp };
