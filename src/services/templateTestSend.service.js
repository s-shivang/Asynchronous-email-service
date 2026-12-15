// Test-send: renders the template at acceptance time using the same renderer
// as a real send, persists the rendered snapshot, and enqueues through the
// standard email_messages -> email_outbox -> BullMQ -> worker -> SMTP pipeline.
const { AppError } = require("../errors/AppError");
const { PRIORITY_TO_QUEUE, JOB_NAMES, buildJobId } = require("../config/queues");
const { parseEmailAddress } = require("../utils/emailAddress");
const { renderTemplate, TemplateRenderError } = require("../templates/templateRenderer");
const { hashCanonical } = require("../utils/canonicalJson");
const { createRepositories } = require("../repositories");
const { reserveIdempotencyKey } = require("./idempotencyReservation");

const OPERATION = "test_send";

const createTemplateTestSendService = ({ env, logger, db, repositories = createRepositories() }) => {
    const send = async ({ id, scope, body, requestId }) => {
        const template = await repositories.templates.findByIdInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        if (!template) throw AppError.notFound("Template not found");
        if (!template.subject_template || (!template.html_template && !template.text_template)) {
            throw AppError.unprocessable("Template has no content to send");
        }

        const data = body.sample_data ?? template.sample_data ?? {};
        let rendered;
        try {
            rendered = renderTemplate({
                template,
                data,
                mode: "send",
                maxHtmlBytes: env.EMAIL_RENDER_MAX_HTML_BYTES,
            });
        } catch (error) {
            if (error instanceof TemplateRenderError) {
                throw AppError.unprocessable(error.message, error.errors);
            }
            throw error;
        }

        const windowStart = new Date(Date.now() - 24 * 3600 * 1000);
        const testSendsInWindow = await repositories.emails.countTestSendsSinceInScope(db, { tenantId: scope.tenantId, organizationId: scope.organizationId, since: windowStart });
        if (testSendsInWindow >= env.EMAIL_TEST_SEND_DAILY_LIMIT) {
            throw AppError.rateLimited(`Test-send limit of ${env.EMAIL_TEST_SEND_DAILY_LIMIT} per 24h has been reached for this organization`);
        }

        const parsedRecipient = parseEmailAddress(body.recipient.email);
        if (!parsedRecipient.ok) throw AppError.validation(`recipient.email ${parsedRecipient.reason}`, [{ path: "recipient.email", message: parsedRecipient.reason }]);
        const recipients = [{ type: "TO", email: parsedRecipient.address, normalized: parsedRecipient.normalized, name: body.recipient.name || null }];

        const requestHash = hashCanonical({ operation: OPERATION, templateId: id, data, recipient: recipients[0].normalized });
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
                classification: "TEST",
                priority,
                queueName: PRIORITY_TO_QUEUE[priority],
                contentMode: "TEMPLATE",
                subject: rendered.subject,
                renderedHtml: rendered.html,
                renderedText: rendered.text,
                templateData: data,
                replyTo: null,
                status: "QUEUED",
                idempotencyKey: scope.idempotencyKey,
                requestId,
                metadata: { auth_type: scope.authType, test_send: true },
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

        logger.info(outcome.replayed ? "template.test_send.replayed" : "template.test_send.committed", { requestId, emailId: outcome.emailId, templateId: id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        return outcome;
    };

    return { send };
};

module.exports = { createTemplateTestSendService };
