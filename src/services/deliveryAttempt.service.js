const { PRIORITY_TO_QUEUE, JOB_NAMES, buildJobId } = require("../config/queues");
const { createRepositories } = require("../repositories");
const { createRetryPolicy } = require("../retry/retryPolicy");
const { POLICY_TYPES } = require("../retry/retryClassifier");

// Small opaque reference only -- never the full provider response, which may
// carry recipient PII or provider-side secrets. Phase 4's real adapter is
// expected to produce something similarly bounded (e.g. a message id or a
// truncated status line), not a raw response dump.
const MAX_RESPONSE_REFERENCE_LEN = 500;
const sanitizeReference = (value) => (typeof value === "string" ? value.slice(0, MAX_RESPONSE_REFERENCE_LEN) : null);
const sanitizeMessage = (value) => (typeof value === "string" ? value.slice(0, 2000) : null);

/**
 * Persists the outcome of one delivery attempt and drives the email's next
 * state. Each outcome is exactly one PostgreSQL transaction (attempt
 * completion + email_messages transition + status_transitions row, plus a
 * new retry outbox row or a DLQ row where applicable) -- see
 * docs/phase-3-queue-reliability.md "Delivery attempt lifecycle" for the
 * exact statements and why each guard predicate is there.
 *
 * @param {{ env: object, logger: object, db: object, repositories?: object, retryPolicy?: object }} deps
 */
const createDeliveryAttemptService = ({ env, logger, db, repositories = createRepositories(), retryPolicy = createRetryPolicy(env) }) => {
    /**
     * Shared tail for every path that ends the email's life: complete the
     * attempt row with whatever result/error_class ACTUALLY happened on
     * this attempt (never reclassified), move email_messages to
     * FAILED_TERMINAL, append the transition, create exactly one DLQ row --
     * all one transaction (spec §24: DLQ creation must be atomic with the
     * terminal transition).
     */
    const finalizeTerminal = async ({ attemptId, attemptNo, email, requestId, workerId, attemptResult, errorClass, errorCode, errorMessage, retryable, terminalReason, provider, providerConfigId }) =>
        db.withTransaction(async (client) => {
            await repositories.deliveryAttempts.complete(client, {
                id: attemptId,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                result: attemptResult,
                errorClass,
                errorCode,
                errorMessage,
                retryable,
                provider,
                providerConfigId,
            });

            const updated = await repositories.emails.markFailedTerminalInScope(client, {
                id: email.id,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                errorCode,
                errorMessage,
            });
            if (!updated) throw new Error(`email ${email.id} was no longer PROCESSING when marking terminal failure`);

            await repositories.statusTransitions.append(client, {
                emailId: email.id,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                fromStatus: "PROCESSING",
                toStatus: "FAILED_TERMINAL",
                reason: terminalReason,
                actorType: "SYSTEM",
                userId: null,
                requestId,
                attemptNo,
            });

            const dlqEntry = await repositories.dlq.create(client, {
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                emailId: email.id,
                sourceQueue: email.queue_name,
                terminalReason,
                errorClass,
                errorCode,
                errorMessage,
                attemptCount: attemptNo,
                actorType: "SYSTEM",
            });

            logger.warn("email.failed_terminal", { emailId: email.id, attemptNo, errorClass, errorCode, terminalReason, workerId });
            logger.warn("dlq.created", { emailId: email.id, dlqEntryId: dlqEntry.id, sourceQueue: email.queue_name, terminalReason });
            return { status: "FAILED_TERMINAL", email: updated, dlqEntry };
        });

    const success = async ({ attemptId, attemptNo, email, requestId, workerId, providerMessageId, providerResponseReference, provider, providerConfigId, recipientOutcome }) =>
        db.withTransaction(async (client) => {
            await repositories.deliveryAttempts.complete(client, {
                id: attemptId,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                result: "SUCCESS",
                retryable: false,
                providerResponseReference: sanitizeReference(providerResponseReference),
                provider,
                providerConfigId,
            });

            const updated = await repositories.emails.markAcceptedInScope(client, {
                id: email.id,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                provider: provider ?? null,
                providerMessageId: providerMessageId ?? null,
            });
            if (!updated) throw new Error(`email ${email.id} was no longer PROCESSING when completing a successful attempt`);

            // recipientOutcome (Phase 4): when the provider distinguishes
            // accepted vs. rejected recipients, persist that honestly instead
            // of blanket-marking every recipient ACCEPTED (spec §31, "partial
            // SMTP acceptance"). Phase 3's test executor never supplies this,
            // so it keeps the original all-accepted behaviour.
            if (recipientOutcome) {
                const acceptedEmails = (recipientOutcome.accepted || []).map((r) => r.email.toLowerCase());
                const rejectedEmails = (recipientOutcome.rejected || []).map((r) => r.email.toLowerCase());
                if (acceptedEmails.length) {
                    await repositories.recipients.markAcceptedByAddressesInScope(client, { emailId: email.id, tenantId: email.tenant_id, organizationId: email.organization_id, normalizedEmails: acceptedEmails });
                }
                if (rejectedEmails.length) {
                    await repositories.recipients.markFailedByAddressesInScope(client, {
                        emailId: email.id,
                        tenantId: email.tenant_id,
                        organizationId: email.organization_id,
                        normalizedEmails: rejectedEmails,
                        errorMessage: "rejected by provider",
                    });
                    logger.warn("attempt.partial_acceptance", { emailId: email.id, attemptNo, workerId, rejectedCount: rejectedEmails.length, acceptedCount: acceptedEmails.length });
                }
            } else {
                await repositories.recipients.markAcceptedByEmailInScope(client, { emailId: email.id, tenantId: email.tenant_id, organizationId: email.organization_id });
            }

            await repositories.statusTransitions.append(client, {
                emailId: email.id,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                fromStatus: "PROCESSING",
                toStatus: "ACCEPTED",
                reason: "provider_accepted",
                actorType: "SYSTEM",
                userId: null,
                requestId,
                attemptNo,
            });

            // Phase 6: a message that reaches ACCEPTED after being manually
            // redriven (dlqRedrive.service.js) resolves its REDRIVEN DLQ
            // entry here, atomically with the ACCEPTED transition -- never
            // merely because work was requeued (spec §24), only on this
            // confirmed successful provider acceptance. A safe no-op for the
            // overwhelming majority of sends, which were never in the DLQ.
            await repositories.dlq.resolveRedrivenByEmailInScope(client, { emailId: email.id, tenantId: email.tenant_id, organizationId: email.organization_id });

            logger.info("attempt.success", { emailId: email.id, attemptNo, workerId, tenantId: email.tenant_id, organizationId: email.organization_id });
            return { status: "ACCEPTED", email: updated };
        });

    /**
     * @param {{ error?: { code?, smtpCode?, message? } }} input error is the
     *   normalized signal already classified RETRYABLE by retry/retryClassifier.js
     */
    const retryableFailure = async ({ attemptId, attemptNo, email, requestId, workerId, error, provider, providerConfigId }) => {
        const errorMessage = sanitizeMessage(error?.message);
        const errorCode = error?.code || error?.smtpCode ? String(error.code || error.smtpCode) : null;

        if (retryPolicy.isTerminal(attemptNo, env.EMAIL_RETRY_MAX_ATTEMPTS)) {
            logger.warn("attempt.retryable_failure", { emailId: email.id, attemptNo, workerId, exhausted: true });
            return finalizeTerminal({
                attemptId,
                attemptNo,
                email,
                requestId,
                workerId,
                attemptResult: "RETRYABLE_FAILURE", // honest: this attempt's error WAS retryable in nature
                errorClass: "RETRYABLE",
                errorCode,
                errorMessage,
                retryable: false, // ...but no further retry will occur: the budget is exhausted
                terminalReason: "retry_budget_exhausted",
                provider,
                providerConfigId,
            });
        }

        const delayMs = retryPolicy.nextRetryDelayMs(attemptNo);
        const nextRetryAt = new Date(Date.now() + delayMs);
        const nextAttemptNo = attemptNo + 1;

        return db.withTransaction(async (client) => {
            await repositories.deliveryAttempts.complete(client, {
                id: attemptId,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                result: "RETRYABLE_FAILURE",
                errorClass: "RETRYABLE",
                errorCode,
                errorMessage,
                retryable: true,
                nextRetryAt,
                provider,
                providerConfigId,
            });

            const updated = await repositories.emails.markRetryWaitInScope(client, {
                id: email.id,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                nextRetryAt,
                errorCode,
                errorMessage,
            });
            if (!updated) throw new Error(`email ${email.id} was no longer PROCESSING when scheduling a retry`);

            await repositories.statusTransitions.append(client, {
                emailId: email.id,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                fromStatus: "PROCESSING",
                toStatus: "RETRY_WAIT",
                reason: "retryable_failure",
                actorType: "SYSTEM",
                userId: null,
                requestId,
                attemptNo,
                metadata: { next_retry_at: nextRetryAt.toISOString(), delay_ms: delayMs },
            });

            // New outbox row per retry cycle, own stable job id -- see
            // config/queues.js buildJobId.emailRetry for why this must not
            // reuse the first attempt's job id.
            await repositories.outbox.insertPending(client, {
                emailId: email.id,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                queueName: email.queue_name || PRIORITY_TO_QUEUE[email.priority],
                jobName: JOB_NAMES.SEND_EMAIL,
                jobId: buildJobId.emailRetry(email.id, nextAttemptNo),
                payload: { email_id: email.id, tenant_id: email.tenant_id, organization_id: email.organization_id, attempt_no: nextAttemptNo },
                availableAt: nextRetryAt,
            });

            logger.info("email.retry_scheduled", { emailId: email.id, failedAttemptNo: attemptNo, nextAttemptNo, delayMs, nextRetryAt: nextRetryAt.toISOString(), workerId });
            return { status: "RETRY_WAIT", email: updated, nextRetryAt };
        });
    };

    const permanentFailure = ({ attemptId, attemptNo, email, requestId, workerId, error, provider, providerConfigId }) => {
        logger.warn("attempt.permanent_failure", { emailId: email.id, attemptNo, workerId, errorCode: error?.code || error?.type });
        // error.type may be a POLICY_TYPES member (e.g. UNAUTHORIZED_RAW_SEND,
        // SENDER_NOT_ALLOWED) -- the schema's error_class check constraint
        // supports 'POLICY' distinctly from 'PERMANENT' (migration 002), so
        // preserve that distinction instead of collapsing every non-retryable
        // outcome into PERMANENT.
        const errorClass = error?.type && POLICY_TYPES.has(error.type) ? "POLICY" : "PERMANENT";
        return finalizeTerminal({
            attemptId,
            attemptNo,
            email,
            requestId,
            workerId,
            attemptResult: "PERMANENT_FAILURE",
            errorClass,
            errorCode: error?.code || (error?.type ?? null),
            errorMessage: sanitizeMessage(error?.message),
            retryable: false,
            terminalReason: error?.type || "permanent_failure",
            provider,
            providerConfigId,
        });
    };

    const ambiguousFailure = async ({ attemptId, attemptNo, email, requestId, workerId, error, providerResponseReference, provider, providerConfigId }) => {
        const errorMessage = sanitizeMessage(error?.message);
        return db.withTransaction(async (client) => {
            await repositories.deliveryAttempts.complete(client, {
                id: attemptId,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                result: "AMBIGUOUS",
                errorClass: "AMBIGUOUS",
                errorMessage,
                retryable: false,
                providerResponseReference: sanitizeReference(providerResponseReference),
                provider,
                providerConfigId,
            });

            const updated = await repositories.emails.markDeliveryUnknownInScope(client, {
                id: email.id,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                errorMessage,
            });
            if (!updated) throw new Error(`email ${email.id} was no longer PROCESSING when marking ambiguous delivery`);

            // Deliberately no retry, no DLQ: "provider may have accepted but
            // response was lost" must never trigger an automatic resend --
            // see docs/architecture.md §4 (ambiguous delivery) and Phase 10's
            // future reconciliation, which owns resolving this state.
            await repositories.statusTransitions.append(client, {
                emailId: email.id,
                tenantId: email.tenant_id,
                organizationId: email.organization_id,
                fromStatus: "PROCESSING",
                toStatus: "DELIVERY_UNKNOWN",
                reason: "ambiguous_failure",
                actorType: "SYSTEM",
                userId: null,
                requestId,
                attemptNo,
            });

            logger.warn("attempt.ambiguous", { emailId: email.id, attemptNo, workerId });
            return { status: "DELIVERY_UNKNOWN", email: updated };
        });
    };

    return { success, retryableFailure, permanentFailure, ambiguousFailure };
};

module.exports = { createDeliveryAttemptService, MAX_RESPONSE_REFERENCE_LEN };
