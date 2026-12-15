// Phase 15 (Workstream 2, Platform/System Email). Durable acceptance for
// genuine Triostack system messages (password reset, OTP, email
// verification, account invitations, security alerts) -- a SEPARATE service
// from emailAcceptance.service.js, not a mode flag on it, so the two code
// paths can never accidentally share a mistake: this one is TEMPLATE-only,
// single-recipient, PLATFORM-scoped by construction (scope arrives already
// fixed via platformScope.middleware.js -- this service never reads or
// trusts a tenant_id/organization_id from anywhere). It skips the per-tenant
// admission throttle (identity-service is trusted internal infrastructure,
// not a tenant needing rate-limiting -- that one genuinely doesn't apply)
// and, for now, suppression -- see accept()'s own doc comment below for why
// that omission is an intentional, TEMPORARY gap being tracked as a
// follow-up, not a claim that bounce/complaint suppression has no meaning
// for platform mail.
//
// One PostgreSQL transaction, same shape as the tenant path:
//   SELECT idempotency key FOR UPDATE (expiry-aware, shared with the tenant path)
//     -> INSERT email_messages (scope_type = 'PLATFORM', tenant_id/organization_id = NULL)
//     -> INSERT email_recipients (exactly one row)
//     -> INSERT email_status_transitions (NULL -> QUEUED)
//     -> INSERT email_outbox (PENDING, priority = 'critical' -- see below)
//     -> UPDATE email_idempotency_keys SET email_id
//   COMMIT -> 202
const { AppError } = require("../errors/AppError");
const { PRIORITY_TO_QUEUE, JOB_NAMES, buildJobId } = require("../config/queues");
const { hashCanonical } = require("../utils/canonicalJson");
const { createRepositories } = require("../repositories");
const { createTemplateResolver, TemplateResolutionError } = require("../templates/templateResolver");
const { validateVariableData } = require("../templates/templateVariables");
const { reserveIdempotencyKey } = require("./idempotencyReservation");

const OPERATION = "platform_send";
const INITIAL_STATUS = "QUEUED";
// Every governed system template is time-sensitive security material
// (password reset, OTP, ...) -- never left to a caller-chosen priority.
const PRIORITY = "critical";

/**
 * @param {{ env: object, logger: object, db: object, repositories?: object, templateResolver?: object }} deps
 */
const createPlatformEmailAcceptanceService = ({ env, logger, db, repositories = createRepositories(), templateResolver = createTemplateResolver({ db, repositories }) }) => {
    const resolveTemplateLock = async ({ templateCode, variables }) => {
        let resolved;
        try {
            // tenantId/organizationId are ALWAYS null here -- resolveByCode's
            // own SQL (see template.repository.js) only matches
            // scope_type = 'PLATFORM' rows once both are null, exactly the
            // isolation this endpoint needs: a platform send can never
            // accidentally pick up a tenant's own template override.
            resolved = await templateResolver.resolve({ tenantId: null, organizationId: null, templateCode });
        } catch (error) {
            if (error instanceof TemplateResolutionError) {
                throw AppError.unprocessable(error.message, [{ path: "template_code", message: error.message }]);
            }
            throw error;
        }
        const check = validateVariableData(resolved.version.variable_schema, variables ?? {}, { mode: "strict" });
        if (!check.ok) {
            throw AppError.unprocessable("template variable validation failed", check.errors);
        }
        return { templateId: resolved.template.id, templateVersionId: resolved.version.id };
    };

    const buildMessageRow = ({ scope, body, requestId, templateLock }) => ({
        // scope_type is inferred by email.repository.js#insert from
        // tenantId's nullity -- tenantId: null here is what actually makes
        // this a PLATFORM row, not a separate flag that could drift from it.
        tenantId: null,
        organizationId: null,
        userId: null,
        actorType: "SYSTEM",
        softwareId: null,
        caller: scope.caller,
        eventCode: null,
        templateCode: body.template_code,
        templateId: templateLock.templateId,
        templateVersionId: templateLock.templateVersionId,
        providerConfigId: null,
        senderIdentityId: null,
        classification: "STANDARD",
        priority: PRIORITY,
        queueName: PRIORITY_TO_QUEUE[PRIORITY],
        contentMode: "TEMPLATE",
        subject: null,
        renderedHtml: null,
        renderedText: null,
        templateData: body.variables ?? null,
        replyTo: null,
        status: INITIAL_STATUS,
        idempotencyKey: scope.idempotencyKey,
        requestId,
        // Never OTP/reset-token/reset-URL material here -- metadata is
        // logged/queried far more casually than templateData, and this
        // service never puts secret variable VALUES into it (spec: "Never
        // log OTP, reset token, reset URL secret"). Only non-secret shape.
        metadata: { auth_type: scope.authType },
    });

    /**
     * @param {{ scope: object, body: object, requestId: string }} input  scope = req.internalContext (PLATFORM, from platformScope.middleware.js)
     * @returns {Promise<{ emailId: string, status: string, replayed: boolean }>}
     */
    const accept = async ({ scope, body, requestId }) => {
        // Resolved BEFORE the idempotency reservation (same discipline as
        // the tenant path): an unknown/unpublished template must reject
        // outright, never reserve a key or reach email_outbox.
        const templateLock = await resolveTemplateLock({ templateCode: body.template_code, variables: body.variables });

        const recipient = { type: "TO", email: body.recipient.email.address, normalized: body.recipient.email.normalized, name: body.recipient.name || null };

        // No suppression check -- an INTENTIONAL, TEMPORARY limitation, not
        // a claim that suppression doesn't structurally apply here. Today
        // email_suppressions (Phase 10) is scoped only to TENANT_ORG, so
        // there is genuinely nothing to check yet for a PLATFORM send. But
        // a permanently hard-bounced address is just as real a problem for
        // identity-service (password reset/OTP hammering a dead mailbox
        // forever) as it is for a tenant's marketing mail. Once real
        // provider webhooks exist for platform sends, this needs either a
        // PLATFORM-scoped row in email_suppressions or a provider-level/
        // global recipient-reputation layer -- tracked as a follow-up, not
        // dropped. Until then, identity-service's own OTP/reset-attempt
        // rate limiting is the only backstop against repeatedly emailing an
        // invalid address.
        //
        // No tenant admission throttle: Layer A (tenantRateLimit.service.js)
        // exists to protect one tenant's send capacity from another's;
        // identity-service is trusted platform infrastructure, not a tenant.
        const requestHash = hashCanonical({ operation: OPERATION, template_code: body.template_code, recipient: recipient.normalized, variables: body.variables ?? null });
        const expiresAt = new Date(Date.now() + env.EMAIL_IDEMPOTENCY_TTL_DAYS * 24 * 3600 * 1000);

        const outcome = await db.withTransaction(async (client) => {
            // Idempotency here is keyed on Idempotency-Key (the reset
            // ATTEMPT, per the caller's own header) scoped to tenant_id =
            // organization_id = NULL -- never derived from the recipient
            // email address, so a genuine second reset attempt for the same
            // person is never conflated with a replay of the first.
            const reservation = await reserveIdempotencyKey(client, { repositories, scope, operation: OPERATION, requestHash, expiresAt });
            if (reservation.replay) {
                return { emailId: reservation.message.id, status: reservation.message.status, replayed: true };
            }

            const message = await repositories.emails.insert(client, buildMessageRow({ scope, body, requestId, templateLock }));

            await repositories.recipients.insertMany(client, { emailId: message.id, tenantId: null, organizationId: null, recipients: [recipient] });

            await repositories.statusTransitions.append(client, {
                emailId: message.id,
                tenantId: null,
                organizationId: null,
                fromStatus: null,
                toStatus: INITIAL_STATUS,
                reason: "accepted",
                actorType: "SYSTEM",
                userId: null,
                requestId,
            });

            await repositories.outbox.insertPending(client, {
                emailId: message.id,
                tenantId: null,
                organizationId: null,
                queueName: message.queue_name,
                jobName: JOB_NAMES.SEND_EMAIL,
                jobId: buildJobId.email(message.id),
                payload: { email_id: message.id, tenant_id: null, organization_id: null },
            });

            await repositories.idempotency.attachEmail(client, {
                id: reservation.row.id,
                tenantId: null,
                organizationId: null,
                emailId: message.id,
                responseSnapshot: { email_id: message.id, status: message.status },
            });

            return { emailId: message.id, status: message.status, replayed: false };
        });

        logger.info(outcome.replayed ? "platform_email.accept.replayed" : "platform_email.accept.committed", {
            requestId,
            emailId: outcome.emailId,
            caller: scope.caller,
            templateCode: body.template_code,
            // Never the recipient email or any variable value.
        });

        return outcome;
    };

    return { accept };
};

module.exports = { createPlatformEmailAcceptanceService, INITIAL_STATUS, OPERATION };
