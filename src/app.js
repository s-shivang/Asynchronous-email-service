const express = require("express");
const helmet = require("helmet");
const { requestId } = require("./middleware/requestId.middleware");
const { requestContext } = require("./middleware/requestContext.middleware");
const { createInternalAuth } = require("./middleware/internalAuth.middleware");
const { trustedScope } = require("./middleware/trustedScope.middleware");
const { platformScope } = require("./middleware/platformScope.middleware");
const { requireCaller } = require("./middleware/requireCaller.middleware");
const { notFound } = require("./middleware/notFound.middleware");
const { errorHandler } = require("./middleware/errorHandler.middleware");
const { createHealthRoutes } = require("./routes/health.routes");
const { createInternalRoutes } = require("./routes/internal.routes");
const { createInternalEmailRoutes } = require("./routes/internalEmail.routes");
const { createInternalEmailDeliveryRoutes } = require("./routes/internalEmailDelivery.routes");
const { createInternalProviderRoutes } = require("./routes/internalProvider.routes");
const { createInternalSenderRoutes } = require("./routes/internalSender.routes");
const { createInternalDlqRoutes } = require("./routes/internalDlq.routes");
const { createInternalOutboxRoutes } = require("./routes/internalOutbox.routes");
const { createInternalPlatformEmailRoutes } = require("./routes/internalPlatformEmail.routes");
const { createInternalAttachmentRoutes } = require("./routes/internalAttachment.routes");
const { createInternalBulkRoutes } = require("./routes/internalBulk.routes");
const { createInternalTemplateRoutes } = require("./routes/internalTemplate.routes");
const { createInternalLayoutRoutes } = require("./routes/internalLayout.routes");
const { createInternalWebhookEventRoutes } = require("./routes/internalWebhookEvent.routes");
const { createInternalSuppressionRoutes } = require("./routes/internalSuppression.routes");
const { createWebhookIngestionRoutes } = require("./routes/webhookIngestion.routes");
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

    // Phase 10 (spec §5/§42): public webhook ingress. Mounted BEFORE the
    // global express.json() below and entirely outside the /internal chain
    // -- no internalAuth, no trustedScope, no browser session. Auth here is
    // provider-signature verification inside webhookIngestion.service.js;
    // the route owns its own express.raw() body parser (see
    // webhookIngestion.routes.js) so the exact bytes the provider sent are
    // never re-serialized before that verification runs.
    if (emailServices) {
        app.use("/webhooks", createWebhookIngestionRoutes({ env, webhookIngestionService: emailServices.webhookIngestion }));
    }

    // Phase 15 (Workstream 2, Platform/System Email): mounted BEFORE the
    // generic tenant-scoped /internal chain below, with its OWN complete
    // auth -> capability -> body-parsing -> scope chain. This is
    // deliberate, not an oversight: the generic chain's trustedScope()
    // treats X-Tenant-Id/X-Organization-Id as MANDATORY, which is exactly
    // wrong for a route that must never let the caller supply (or omit)
    // scope at all -- see platformScope.middleware.js. Registering it first
    // means a request that matches this path is fully handled here and
    // never reaches the generic chain afterward (Express tries mounted
    // middleware in registration order). requireCaller("identity-service")
    // is the ONLY grant on this mount -- identity-service gets nothing else
    // (see internalPlatformEmail.routes.js's doc comment): no
    // provider.manage, template.manage, DLQ, outbox, tenant send, or
    // suppression admin, and bff/notification-service are not granted this
    // route either.
    if (emailServices) {
        app.use(
            "/internal/platform/emails",
            createInternalAuth({ env }),
            express.json({ limit: env.HTTP_BODY_LIMIT, strict: true, type: "application/json" }),
            platformScope(),
            requireCaller("identity-service"),
            createInternalPlatformEmailRoutes({ env, services: emailServices })
        );
    }

    // Authentication strictly precedes scope parsing and body parsing: an
    // unauthenticated caller learns nothing about header rules or JSON limits.
    app.use("/internal", createInternalAuth({ env }), trustedScope({ requireScope: true }));
    app.use(express.json({ limit: env.HTTP_BODY_LIMIT, strict: true, type: "application/json" }));
    // Diagnostic context echo: non-production only (docs/phase-2 §/internal/context).
    if (env.NODE_ENV !== "production") {
        app.use("/internal", createInternalRoutes());
    }
    if (emailServices) {
        // /internal/emails is the one route family with more than one
        // authorized caller -- see internalEmail.routes.js for the
        // per-route requireCaller() grants (POST / is the only route
        // notification-service may reach; everything else on this family
        // is bff-only, matching what Notification Service actually calls
        // today per the Phase 11 audit -- no speculative grant for a route
        // it doesn't use).
        app.use("/internal/emails", createInternalEmailRoutes({ env, services: emailServices }));
        // Phase 4: provider/sender administration. Internal-service-scope
        // only, same auth/scope chain as /internal/emails -- no BFF proxy
        // route exists for these yet (spec §67, explicitly deferred to a
        // later phase). Phase 13: explicitly bff-only -- Notification
        // Service has no legitimate reason to read/mutate provider or
        // sender configuration.
        app.use("/internal/providers", requireCaller("bff"), createInternalProviderRoutes({ services: emailServices }));
        app.use("/internal/senders", requireCaller("bff"), createInternalSenderRoutes({ services: emailServices }));
        // Phase 6: delivery administration. Message list/attempts/
        // transitions extend /internal/emails; DLQ list/detail/redrive and
        // the optional delivery summary are their own mounts. Phase 13:
        // bff-only -- these are admin/operator surfaces, not something
        // Notification Service's own handoff flow ever needs.
        app.use("/internal/dlq", requireCaller("bff"), createInternalDlqRoutes({ env, services: emailServices }));
        // Phase 13: outbox admin visibility + PUBLISH_FAILED recovery -- bff-only.
        app.use("/internal/outbox", requireCaller("bff"), createInternalOutboxRoutes({ env, services: emailServices }));
        // Phase 14 (attachments): retention-awareness for the document/
        // storage service -- bff-only until a real document-service caller
        // identity exists (see internalAttachment.routes.js).
        app.use("/internal/attachments", requireCaller("bff"), createInternalAttachmentRoutes({ services: emailServices }));
        app.use("/internal/email-delivery", requireCaller("bff"), createInternalEmailDeliveryRoutes({ services: emailServices }));
        // Phase 7: canonical template backend. Same auth/scope chain as
        // every other /internal/* mount. Phase 13: bff-only -- template
        // authoring is a tenant-admin/UI concern, not part of Notification
        // Service's job (it only ever references a template_code, never
        // manages template content -- Phase 11 spec §12).
        app.use("/internal/templates", requireCaller("bff"), createInternalTemplateRoutes({ env, services: emailServices }));
        app.use("/internal/layouts", requireCaller("bff"), createInternalLayoutRoutes({ services: emailServices }));
        // Phase 10: webhook event visibility/reprocess and suppression
        // administration. Same auth/scope chain as every other /internal/*
        // mount -- these are ordinary tenant-scoped admin APIs, distinct
        // from the public /webhooks ingress mounted above. Phase 13:
        // bff-only -- suppression/webhook-event ADMINISTRATION is an
        // operator/UI action; Notification Service only ever benefits from
        // suppression enforcement happening automatically inside
        // POST /internal/emails, never from managing suppressions directly.
        app.use("/internal/webhook-events", requireCaller("bff"), createInternalWebhookEventRoutes({ env, services: emailServices }));
        app.use("/internal/suppressions", requireCaller("bff"), createInternalSuppressionRoutes({ env, services: emailServices }));
        // Workstream 5: dedicated bulk-email domain -- an admin/UI ("Email ->
        // Bulk Sends") surface, bff-only, same reasoning as every other
        // admin mount above. Bulk is NEVER reachable through
        // /internal/emails (see validators/emailRequest.js's
        // SINGLE_SEND_PRIORITIES).
        app.use("/internal/bulk-jobs", requireCaller("bff"), createInternalBulkRoutes({ env, services: emailServices }));
    }

    app.use(notFound());
    app.use(errorHandler({ logger }));

    return app;
};

module.exports = { createApp };
