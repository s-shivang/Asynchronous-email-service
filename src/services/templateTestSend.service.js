// Test-send (spec §38-40): renders using the SAME renderer/lock model as a
// real send, then goes through the REAL pipeline -- email_messages -> outbox
// -> BullMQ -> worker -> SMTP -- never a direct controller-to-SMTP shortcut.
// The only differences from a normal TEMPLATE accept() are: (1) the version
// is whatever the caller names (draft or published, not just the resolved
// published default -- an editor needs to test a draft before publishing),
// and (2) classification is always TEST, never STANDARD.
const { AppError } = require("../errors/AppError");
const { PRIORITY_TO_QUEUE, JOB_NAMES, buildJobId } = require("../config/queues");
const { parseEmailAddress } = require("../utils/emailAddress");
const { validateVariableData } = require("../templates/templateVariables");
const { hashCanonical } = require("../utils/canonicalJson");
const { createRepositories } = require("../repositories");
const { createSuppressionService } = require("./suppression.service");
const { reserveIdempotencyKey } = require("./idempotencyReservation");

const OPERATION = "test_send";

const createTemplateTestSendService = ({ env, logger, db, repositories = createRepositories(), suppressionService = createSuppressionService({ env, logger, db, repositories }) }) => {
    const send = async ({ id, scope, body, requestId }) => {
        const template = await repositories.templates.findByIdInScopeAny(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        if (!template) throw AppError.notFound("Template not found");

        const versionId = body.version_id || template.current_draft_version_id || template.published_version_id;
        if (!versionId) throw AppError.unprocessable("Template has no draft or published version to test-send");
        const version = await repositories.templateVersions.findByIdInScope(db, { id: versionId, templateId: id });
        if (!version) throw AppError.notFound("Template version not found");
        if (!version.subject_template && !version.designer_schema?.blocks?.length) {
            throw AppError.unprocessable("Template version has no content to send");
        }

        const data = body.sample_data ?? version.sample_data ?? {};
        const variableCheck = validateVariableData(version.variable_schema, data, { mode: "strict" });
        if (!variableCheck.ok) throw AppError.unprocessable("template variable validation failed", variableCheck.errors);

        // Phase 13 (spec §50): a durable, per-(tenant, organization) abuse
        // throttle -- checked before the idempotency reservation so a
        // throttled request never reserves a key or touches email_outbox.
        // Deliberately a trailing 24h window (not calendar-day), so it can't
        // be trivially reset by waiting for local midnight.
        const windowStart = new Date(Date.now() - 24 * 3600 * 1000);
        const testSendsInWindow = await repositories.emails.countTestSendsSinceInScope(db, { tenantId: scope.tenantId, organizationId: scope.organizationId, since: windowStart });
        if (testSendsInWindow >= env.EMAIL_TEST_SEND_DAILY_LIMIT) {
            throw AppError.rateLimited(`Test-send limit of ${env.EMAIL_TEST_SEND_DAILY_LIMIT} per 24h has been reached for this organization`);
        }

        const parsedRecipient = parseEmailAddress(body.recipient.email);
        if (!parsedRecipient.ok) throw AppError.validation(`recipient.email ${parsedRecipient.reason}`, [{ path: "recipient.email", message: parsedRecipient.reason }]);
        const recipients = [{ type: "TO", email: parsedRecipient.address, normalized: parsedRecipient.normalized, name: body.recipient.name || null }];

        // Suppression check (Phase 13 hardening -- see suppression.service.js's
        // applySuppressionCheck doc comment): a previous implementation of
        // this service had NO suppression check at all, letting a
        // TEST-classified send reach a hard-bounced/complained recipient
        // directly, contradicting the Phase 10 spec. Test-send always has
        // exactly one recipient, so a suppressed recipient here always means
        // the whole request is rejected -- same single-recipient semantics
        // as a normal send.
        await suppressionService.applySuppressionCheck({ tenantId: scope.tenantId, organizationId: scope.organizationId, recipients });

        const requestHash = hashCanonical({ operation: OPERATION, templateId: id, versionId, data, recipient: recipients[0].normalized });
        const expiresAt = new Date(Date.now() + env.EMAIL_IDEMPOTENCY_TTL_DAYS * 24 * 3600 * 1000);
        const priority = "transactional";

        const outcome = await db.withTransaction(async (client) => {
            const reservation = await reserveIdempotencyKey(client, { repositories, scope, operation: OPERATION, requestHash, expiresAt });
            if (reservation.replay) {
                return { emailId: reservation.message.id, status: reservation.message.status, replayed: true };
            }

            const message = await repositories.emails.insert(client, {
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                userId: scope.userId,
                actorType: scope.actorType,
                softwareId: scope.softwareId,
                caller: scope.caller,
                eventCode: template.event_code,
                templateCode: template.template_code,
                templateId: template.id,
                templateVersionId: version.id,
                providerConfigId: body.provider_config_id ?? null,
                senderIdentityId: body.sender_identity_id ?? null,
                classification: "TEST",
                priority,
                queueName: PRIORITY_TO_QUEUE[priority],
                contentMode: "TEMPLATE",
                subject: null,
                renderedHtml: null,
                renderedText: null,
                templateData: data,
                replyTo: null,
                status: "QUEUED",
                idempotencyKey: scope.idempotencyKey,
                requestId,
                metadata: { auth_type: scope.authType, test_send: true, template_version_id: version.id },
            });

            await repositories.recipients.insertMany(client, { emailId: message.id, tenantId: scope.tenantId, organizationId: scope.organizationId, recipients });
            await repositories.statusTransitions.append(client, { emailId: message.id, tenantId: scope.tenantId, organizationId: scope.organizationId, fromStatus: null, toStatus: "QUEUED", reason: "test_send_accepted", actorType: scope.actorType, userId: scope.userId, requestId });
            await repositories.outbox.insertPending(client, {
                emailId: message.id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                queueName: message.queue_name,
                jobName: JOB_NAMES.SEND_EMAIL,
                jobId: buildJobId.email(message.id),
                payload: { email_id: message.id, tenant_id: scope.tenantId, organization_id: scope.organizationId },
            });
            await repositories.idempotency.attachEmail(client, { id: reservation.row.id, tenantId: scope.tenantId, organizationId: scope.organizationId, emailId: message.id, responseSnapshot: { email_id: message.id, status: message.status } });

            return { emailId: message.id, status: message.status, replayed: false };
        });

        logger.info(outcome.replayed ? "template.test_send.replayed" : "template.test_send.committed", { requestId, emailId: outcome.emailId, templateId: id, versionId: version.id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        return outcome;
    };

    return { send };
};

module.exports = { createTemplateTestSendService, OPERATION };
