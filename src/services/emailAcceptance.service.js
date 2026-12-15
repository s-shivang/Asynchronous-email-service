const { AppError } = require("../errors/AppError");
const { PRIORITY_TO_QUEUE, JOB_NAMES, buildJobId } = require("../config/queues");
const { normalizeRecipients, buildLogicalDefinition } = require("../validators/emailRequest");
const { hashCanonical } = require("../utils/canonicalJson");
const { createRepositories } = require("../repositories");
const { createTemplateResolver, TemplateResolutionError } = require("../templates/templateResolver");
const { renderTemplate, TemplateRenderError } = require("../templates/templateRenderer");
const { reserveIdempotencyKey } = require("./idempotencyReservation");
const { createTenantRateLimitService } = require("./tenantRateLimit.service");

const OPERATION = "send";
const INITIAL_STATUS = "QUEUED";

/**
 * Durable acceptance of a single email. One PostgreSQL transaction:
 *
 *   SELECT idempotency key FOR UPDATE (expiry-aware -- see idempotency.repository.js)
 *     ├─ no row / expired row -> insert a fresh reservation
 *     ├─ not expired          -> existing reservation: replay (same hash) or 409 (different hash)
 *     └─ fresh reservation    -> INSERT email_messages
 *                        INSERT email_recipients
 *                        INSERT email_status_transitions (NULL -> QUEUED)
 *                        INSERT email_outbox (PENDING)
 *                        UPDATE email_idempotency_keys SET email_id
 *   COMMIT -> 202
 *
 * Phase 13 (general per-tenant rate limiting): the ONLY Redis touch in this
 * whole flow is the tenant admission throttle, checked FIRST and entirely
 * best-effort -- see tenantRateLimit.service.js. A Redis outage degrades it
 * to "no throttle", it never blocks acceptance; PostgreSQL commit below
 * remains the sole source of truth. Publishing PENDING outbox rows is Phase 3.
 *
 * @param {{ env: object, logger: object, db: { withTransaction: Function }, repositories?: object, tenantRateLimitService?: object }} deps
 */
const createEmailAcceptanceService = ({
    env,
    logger,
    db,
    repositories = createRepositories(),
    templateResolver = createTemplateResolver({ db, repositories }),
    tenantRateLimitService = createTenantRateLimitService({ env, logger }),
}) => {
    const rawSendCallers = new Set(env.EMAIL_RAW_SEND_CALLERS);

    const assertRawSendAllowed = (scope, contentMode) => {
        if (contentMode === "RAW" && !rawSendCallers.has(scope.caller)) {
            throw AppError.unprocessable("Raw subject/body sends are not permitted for this caller; reference a template_code instead");
        }
    };

    /**
     * Resolve and render TEMPLATE-mode emails at acceptance time so the
     * rendered subject/HTML/text snapshot is frozen on email_messages.
     * Updating or deleting the template later will never affect accepted emails.
     */
    const resolveAndRenderTemplate = async ({ scope, body }) => {
        let resolved;
        try {
            resolved = await templateResolver.resolve({ tenantId: scope.tenantId, organizationId: scope.organizationId, templateCode: body.template_code });
        } catch (error) {
            if (error instanceof TemplateResolutionError) {
                throw AppError.unprocessable(error.message, [{ path: "template_code", message: error.message }]);
            }
            throw error;
        }
        try {
            const rendered = renderTemplate({
                template: resolved.template,
                data: body.data ?? {},
                mode: "send",
                maxHtmlBytes: env.EMAIL_RENDER_MAX_HTML_BYTES,
            });
            return {
                templateId: resolved.template.id,
                subject: rendered.subject,
                renderedHtml: rendered.html,
                renderedText: rendered.text,
            };
        } catch (error) {
            if (error instanceof TemplateRenderError) {
                throw AppError.unprocessable(error.message, error.errors);
            }
            throw error;
        }
    };

    const buildMessageRow = ({ scope, body, contentMode, requestId, duplicatesDropped, renderedTemplate }) => ({
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userId: scope.userId,
        actorType: scope.actorType,
        softwareId: scope.softwareId,
        caller: scope.caller,
        eventCode: body.event_code ?? null,
        templateCode: body.template_code ?? null,
        templateId: renderedTemplate ? renderedTemplate.templateId : null,
        classification: body.classification,
        priority: body.priority,
        queueName: PRIORITY_TO_QUEUE[body.priority],
        contentMode,
        subject: renderedTemplate ? renderedTemplate.subject : body.subject,
        renderedHtml: renderedTemplate ? renderedTemplate.renderedHtml : body.html ?? null,
        renderedText: renderedTemplate ? renderedTemplate.renderedText : body.text ?? null,
        templateData: body.data ?? null,
        replyTo: body.reply_to ? body.reply_to.normalized : null,
        status: INITIAL_STATUS,
        idempotencyKey: scope.idempotencyKey,
        requestId,
        metadata: {
            ...(body.metadata || {}),
            auth_type: scope.authType,
            duplicate_recipients_dropped: duplicatesDropped,
        },
    });

    /**
     * @param {{ scope: object, body: object, requestId: string }} input  scope = req.internalContext (validated), body = validated request
     * @returns {Promise<{ emailId: string, status: string, replayed: boolean }>}
     */
    const accept = async ({ scope, body, requestId }) => {
        await tenantRateLimitService.enforce({ tenantId: scope.tenantId, organizationId: scope.organizationId });

        const contentMode = body.template_code !== undefined ? "TEMPLATE" : "RAW";
        assertRawSendAllowed(scope, contentMode);

        // Render before idempotency reservation so invalid template_code or
        // missing variables reject immediately without reserving a key.
        const renderedTemplate = contentMode === "TEMPLATE" ? await resolveAndRenderTemplate({ scope, body }) : null;

        const { recipients, duplicatesDropped } = normalizeRecipients(body.recipients);

        const requestHash = hashCanonical(buildLogicalDefinition(body, recipients));
        const expiresAt = new Date(Date.now() + env.EMAIL_IDEMPOTENCY_TTL_DAYS * 24 * 3600 * 1000);

        const outcome = await db.withTransaction(async (client) => {
            const reservation = await reserveIdempotencyKey(client, { repositories, scope, operation: OPERATION, requestHash, expiresAt });
            if (reservation.replay) {
                return { emailId: reservation.message.id, status: reservation.message.status, replayed: true };
            }

            const message = await repositories.emails.insert(client, buildMessageRow({ scope, body, contentMode, requestId, duplicatesDropped, renderedTemplate }));

            await repositories.recipients.insertMany(client, {
                emailId: message.id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                recipients,
            });

            await repositories.statusTransitions.append(client, {
                emailId: message.id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                fromStatus: null,
                toStatus: INITIAL_STATUS,
                reason: "accepted",
                actorType: scope.actorType,
                userId: scope.userId,
                requestId,
            });

            await repositories.outbox.insertPending(client, {
                emailId: message.id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                queueName: message.queue_name,
                jobName: JOB_NAMES.SEND_EMAIL,
                jobId: buildJobId.email(message.id),
                // ids only -- workers load content from PostgreSQL
                payload: { email_id: message.id, tenant_id: scope.tenantId, organization_id: scope.organizationId },
            });

            await repositories.idempotency.attachEmail(client, {
                id: reservation.row.id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                emailId: message.id,
                responseSnapshot: { email_id: message.id, status: message.status },
            });

            return { emailId: message.id, status: message.status, replayed: false };
        });

        logger.info(outcome.replayed ? "email.accept.replayed" : "email.accept.committed", {
            requestId,
            emailId: outcome.emailId,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            userId: scope.userId,
            caller: scope.caller,
            actorType: scope.actorType,
            priority: body.priority,
            contentMode,
            recipientCount: recipients.length,
            duplicatesDropped,
        });

        return outcome;
    };

    return { accept };
};

module.exports = { createEmailAcceptanceService, INITIAL_STATUS, OPERATION };
