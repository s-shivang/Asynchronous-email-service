// Executes a single email delivery attempt via the centralized Nodemailer SMTP
// adapter and returns a classified outcome (never mutates DB status directly;
// deliveryAttempt.service.js owns state transitions).
//
// Both RAW and TEMPLATE emails already store their rendered subject, HTML, and
// text snapshot on email_messages at acceptance time, so worker execution and
// DLQ redrives always send the exact accepted content even if the template is
// later edited or deleted.
const { createRepositories } = require("../repositories");
const { classify } = require("../retry/retryClassifier");
const { createSmtpAdapter } = require("../providers/smtp/smtp.adapter");
const { createSmtpRateLimitService } = require("../services/smtpRateLimit.service");
const { ProviderError } = require("../providers/provider.errors");

const PROVIDER_LABEL = "SMTP";

/**
 * @param {{ env: object, logger: object, db: object, repositories?: object,
 *           smtpAdapter?: object, smtpRateLimitService?: object }} deps
 */
const createSmtpEmailExecutor = ({
    env,
    logger,
    db,
    repositories = createRepositories(),
    smtpAdapter = createSmtpAdapter({ env }),
    smtpRateLimitService = createSmtpRateLimitService({ env, logger }),
}) => {
    const rawSendCallers = new Set(env.EMAIL_RAW_SEND_CALLERS);

    /**
     * @param {{ email: object, recipients: object[], attempt: { attemptNo: number, emailId: string, tenantId: string, organizationId: string } }} context
     */
    const execute = async ({ email, recipients, attempt }) => {
        const { tenantId, organizationId } = attempt;

        if (email.content_mode !== "TEMPLATE" && email.content_mode !== "RAW") {
            return { outcome: "PERMANENT_FAILURE", error: { type: "INVALID_TEMPLATE", message: `unrecognized content_mode "${email.content_mode}"` } };
        }

        // Revalidate raw-send authorization at execution time in case
        // EMAIL_RAW_SEND_CALLERS changed after acceptance.
        if (email.content_mode === "RAW" && !rawSendCallers.has(email.caller)) {
            return {
                outcome: "PERMANENT_FAILURE",
                error: { type: "UNAUTHORIZED_RAW_SEND", message: `caller "${email.caller}" is no longer authorized for RAW sends` },
            };
        }

        const renderedSubject = email.subject;
        const renderedHtml = email.rendered_html;
        const renderedText = email.rendered_text;
        if (!renderedSubject || (renderedHtml == null && renderedText == null)) {
            return {
                outcome: "PERMANENT_FAILURE",
                error: { type: "INVALID_TEMPLATE", message: "email has no rendered subject/body content to send" },
            };
        }

        // Global SMTP rate limit across all workers and priority queues.
        // Checked before the durable submission marker so a throttled send is
        // cleanly retried without marking submission_started_at.
        const rateLimit = await smtpRateLimitService.consume();
        if (!rateLimit.allowed) {
            logger.warn("smtp_executor.rate_limited", { emailId: email.id, retryAfterMs: rateLimit.retryAfterMs });
            return {
                outcome: "RETRYABLE_FAILURE",
                error: { type: "SMTP_RATE_LIMITED", message: "global SMTP sending rate limit reached; will retry" },
                provider: PROVIDER_LABEL,
            };
        }

        // Durable provider-invocation marker, set immediately before the SMTP
        // call so crash reconciliation knows whether SMTP may have been called.
        const marked = await repositories.emails.markSubmissionStartedInScope(db, { id: email.id, tenantId, organizationId });
        if (!marked) {
            return {
                outcome: "AMBIGUOUS",
                error: { message: "could not record the submission marker before the provider call; the message may no longer be safely claimable" },
                provider: PROVIDER_LABEL,
            };
        }

        const messageContext = {
            replyTo: email.reply_to || undefined,
            subject: renderedSubject,
            html: renderedHtml || null,
            text: renderedText || null,
            recipients: recipients.map((recipient) => ({ email: recipient.email_address, type: recipient.recipient_type })),
            emailId: email.id,
        };

        try {
            const result = await smtpAdapter.send(messageContext);
            return {
                outcome: "SUCCESS",
                providerMessageId: result.providerMessageId || null,
                providerResponseReference: JSON.stringify(result.safeMetadata || {}),
                provider: PROVIDER_LABEL,
                recipientOutcome: { accepted: result.acceptedRecipients || [], rejected: result.rejectedRecipients || [] },
            };
        } catch (rawError) {
            const providerError = rawError instanceof ProviderError ? rawError : smtpAdapter.normalizeError(rawError);
            const normalized = providerError.toNormalizedError ? providerError.toNormalizedError() : { message: providerError.message };
            const classification = classify(normalized);
            const base = { error: normalized, provider: PROVIDER_LABEL };

            if (classification.errorClass === "AMBIGUOUS") return { outcome: "AMBIGUOUS", ...base };
            if (classification.errorClass === "RETRYABLE") return { outcome: "RETRYABLE_FAILURE", ...base };
            return { outcome: "PERMANENT_FAILURE", ...base };
        }
    };

    return { execute };
};

module.exports = { createSmtpEmailExecutor };
