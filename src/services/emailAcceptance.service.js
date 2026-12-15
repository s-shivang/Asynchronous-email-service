const { AppError } = require("../errors/AppError");
const { PRIORITY_TO_QUEUE, JOB_NAMES, buildJobId } = require("../config/queues");
const { normalizeRecipients, buildLogicalDefinition } = require("../validators/emailRequest");
const { hashCanonical } = require("../utils/canonicalJson");
const { createRepositories } = require("../repositories");
const { createTemplateResolver, TemplateResolutionError } = require("../templates/templateResolver");
const { validateVariableData } = require("../templates/templateVariables");
const { createSuppressionService } = require("./suppression.service");
const { reserveIdempotencyKey } = require("./idempotencyReservation");
const { createTenantRateLimitService } = require("./tenantRateLimit.service");
const { createAttachmentResolutionService } = require("./attachmentResolution.service");
const { createDocumentStorage } = require("../storage");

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
 * @param {{ env: object, logger: object, db: { withTransaction: Function }, repositories?: object, suppressionService?: object, tenantRateLimitService?: object }} deps
 */
const createEmailAcceptanceService = ({
    env,
    logger,
    db,
    repositories = createRepositories(),
    templateResolver = createTemplateResolver({ db, repositories }),
    suppressionService = createSuppressionService({ env, logger, db, repositories }),
    tenantRateLimitService = createTenantRateLimitService({ env, logger }),
    attachmentResolutionService = createAttachmentResolutionService({ env, logger, documentStorage: createDocumentStorage({ env, logger }) }),
}) => {
    const rawSendCallers = new Set(env.EMAIL_RAW_SEND_CALLERS);

    const assertRawSendAllowed = (scope, contentMode) => {
        if (contentMode === "RAW" && !rawSendCallers.has(scope.caller)) {
            throw AppError.unprocessable("Raw subject/body sends are not permitted for this caller; reference a template_code instead");
        }
    };

    /**
     * TEMPLATE acceptance validation (spec §43-44): resolve the template
     * hierarchy, require an active/published version, validate the supplied
     * data against ITS variable schema, and reject before ever queueing --
     * never enqueue obviously invalid template work. The resolved
     * template_id/template_version_id are locked onto the message row so a
     * later publish can never change what this queued email will render
     * (spec §11/§42; see docs/phase-7-template-backend.md "Version freezing").
     */
    const resolveTemplateLock = async ({ scope, body }) => {
        let resolved;
        try {
            resolved = await templateResolver.resolve({ tenantId: scope.tenantId, organizationId: scope.organizationId, templateCode: body.template_code });
        } catch (error) {
            if (error instanceof TemplateResolutionError) {
                throw AppError.unprocessable(error.message, [{ path: "template_code", message: error.message }]);
            }
            throw error;
        }
        const check = validateVariableData(resolved.version.variable_schema, body.data ?? {}, { mode: "strict" });
        if (!check.ok) {
            throw AppError.unprocessable("template variable validation failed", check.errors);
        }
        return { templateId: resolved.template.id, templateVersionId: resolved.version.id };
    };

    const buildMessageRow = ({ scope, body, contentMode, requestId, duplicatesDropped, templateLock }) => ({
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userId: scope.userId,
        actorType: scope.actorType,
        softwareId: scope.softwareId,
        caller: scope.caller,
        eventCode: body.event_code ?? null,
        templateCode: body.template_code ?? null,
        templateId: templateLock ? templateLock.templateId : null,
        templateVersionId: templateLock ? templateLock.templateVersionId : null,
        providerConfigId: body.provider_config_id ?? null,
        senderIdentityId: body.sender_identity_id ?? null,
        classification: body.classification,
        priority: body.priority,
        queueName: PRIORITY_TO_QUEUE[body.priority],
        contentMode,
        subject: contentMode === "RAW" ? body.subject : null,
        renderedHtml: contentMode === "RAW" ? body.html ?? null : null,
        renderedText: contentMode === "RAW" ? body.text ?? null : null,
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
        // Admission throttle FIRST (spec: general per-tenant rate limiting)
        // -- a throttled request must cost nothing else: no template
        // resolution, no suppression lookup, no idempotency reservation.
        await tenantRateLimitService.enforce({ tenantId: scope.tenantId, organizationId: scope.organizationId });

        const contentMode = body.template_code !== undefined ? "TEMPLATE" : "RAW";
        assertRawSendAllowed(scope, contentMode);

        // Resolved BEFORE the transaction/idempotency reservation: an
        // invalid template_code or failed variable validation must reject
        // the request outright (spec §43), never reserve an idempotency key
        // or touch email_outbox for work that can never be queued.
        const templateLock = contentMode === "TEMPLATE" ? await resolveTemplateLock({ scope, body }) : null;

        const { recipients, duplicatesDropped } = normalizeRecipients(body.recipients);

        // Suppression check (spec §19-22): applies uniformly regardless of
        // classification -- TEST sends do NOT silently bypass suppression
        // (spec §22). Resolved BEFORE the idempotency reservation, same as
        // the template lock above, so a fully-suppressed send is rejected
        // outright and never reserves a key or reaches email_outbox. Shared
        // with templateTestSend.service.js via suppressionService.applySuppressionCheck
        // -- never reimplemented inline a second time (Phase 13 hardening).
        await suppressionService.applySuppressionCheck({ tenantId: scope.tenantId, organizationId: scope.organizationId, recipients });

        // Phase 14 (attachments): resolved BEFORE the idempotency
        // reservation, same tier as the template lock/suppression checks
        // above -- a request with an invalid/oversized/wrong-tenant
        // attachment must reserve nothing and reach email_outbox for
        // nothing (spec 1.2's full acceptance-order checklist).
        const resolvedAttachments = await attachmentResolutionService.resolveAttachments({ scope, attachments: body.attachments });

        const requestHash = hashCanonical(buildLogicalDefinition(body, recipients));
        const expiresAt = new Date(Date.now() + env.EMAIL_IDEMPOTENCY_TTL_DAYS * 24 * 3600 * 1000);

        const outcome = await db.withTransaction(async (client) => {
            const reservation = await reserveIdempotencyKey(client, { repositories, scope, operation: OPERATION, requestHash, expiresAt });
            if (reservation.replay) {
                return { emailId: reservation.message.id, status: reservation.message.status, replayed: true };
            }

            const message = await repositories.emails.insert(client, buildMessageRow({ scope, body, contentMode, requestId, duplicatesDropped, templateLock }));

            await repositories.recipients.insertMany(client, {
                emailId: message.id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                recipients,
            });

            if (resolvedAttachments.length) {
                await repositories.attachments.insertMany(client, {
                    emailId: message.id,
                    tenantId: scope.tenantId,
                    organizationId: scope.organizationId,
                    attachments: resolvedAttachments,
                });
            }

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
            attachmentCount: resolvedAttachments.length,
        });

        return outcome;
    };

    return { accept };
};

module.exports = { createEmailAcceptanceService, INITIAL_STATUS, OPERATION };
