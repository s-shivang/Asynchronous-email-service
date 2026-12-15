// Turns durably-stored RECEIVED webhook events into recipient/message state
// changes and suppressions. Runs as a polling loop (email-webhook-processor
// role) -- pure PostgreSQL, no Redis/BullMQ dependency at all (spec §30-31:
// "Redis failure must not lose event" is trivially satisfied by never
// depending on Redis for this pipeline in the first place, the same
// architectural choice reconciliation.service.js already made in Phase 4).
const { createRepositories } = require("../repositories");
const { evaluateRecipientTransition, deriveMessageStatus } = require("../webhooks/deliveryStateMachine");
const { createSuppressionService } = require("./suppression.service");
const { parseEmailAddress } = require("../utils/emailAddress");

const HARD_BOUNCE_REASON = "BOUNCE";
const COMPLAINT_REASON = "COMPLAINT";

/**
 * @param {{ env: object, logger: object, db: object, repositories?: object, suppressionService?: object }} deps
 */
const createWebhookProcessorService = ({ env, logger, db, repositories = createRepositories(), suppressionService = createSuppressionService({ env, logger, db, repositories }) }) => {
    /** Bounded retry backoff (spec §33): attempt N waits base*2^(N-1), capped, up to EMAIL_WEBHOOK_MAX_PROCESSING_ATTEMPTS before staying FAILED with no further automatic retry. */
    const nextAttemptDelayMs = (attemptNumber) => Math.min(env.EMAIL_WEBHOOK_RETRY_BASE_MS * 2 ** Math.max(0, attemptNumber - 1), env.EMAIL_WEBHOOK_RETRY_MAX_MS);

    /**
     * One event, one transaction. Every branch below terminates in exactly
     * one of: markProcessed, markUnmatched, or (via the caller's catch)
     * markFailed -- never left silently PROCESSING.
     */
    const processOne = async (event) => {
        await db.withTransaction(async (client) => {
            // Match (spec §23-24): the provider's own message id is the ONLY
            // acceptable match key -- never guess by recipient email alone.
            if (!event.external_message_id) {
                await repositories.webhookEvents.markUnmatched(client, { id: event.id });
                logger.info("webhook_event.unmatched", { webhookEventId: event.id, reason: "no external_message_id" });
                return;
            }
            const email = await repositories.emails.lockByProviderMessageIdInScope(client, {
                providerMessageId: event.external_message_id,
                tenantId: event.tenant_id,
                organizationId: event.organization_id,
            });
            if (!email) {
                await repositories.webhookEvents.markUnmatched(client, { id: event.id });
                logger.info("webhook_event.unmatched", { webhookEventId: event.id, reason: "no local message for provider_message_id" });
                return;
            }

            let recipient = null;
            if (event.recipient_email) {
                const parsed = parseEmailAddress(event.recipient_email);
                if (parsed.ok) {
                    recipient = await repositories.recipients.findByEmailAndAddressInScope(client, { emailId: email.id, tenantId: email.tenant_id, organizationId: email.organization_id, normalizedEmail: parsed.normalized });
                }
            } else if (email) {
                // No recipient named in the event at all (some providers only
                // ever report at message level) -- single-recipient sends are
                // the overwhelming case in this service (spec: bulk is a
                // later phase), so unambiguously resolve to it when there is
                // exactly one recipient; otherwise this event cannot be
                // safely attributed to a specific recipient.
                const all = await repositories.recipients.listByEmailInScope(client, { emailId: email.id, tenantId: email.tenant_id, organizationId: email.organization_id });
                if (all.length === 1) recipient = all[0];
            }

            if (!recipient) {
                await repositories.webhookEvents.markUnmatched(client, { id: event.id });
                logger.info("webhook_event.unmatched", { webhookEventId: event.id, emailId: email.id, reason: "no matching recipient" });
                return;
            }

            const lockedRecipient = await repositories.recipients.lockByIdInScope(client, { id: recipient.id, tenantId: email.tenant_id, organizationId: email.organization_id });

            const decision = evaluateRecipientTransition({
                currentStatus: lockedRecipient.status,
                lastWebhookEventAt: lockedRecipient.last_webhook_event_at,
                normalizedType: event.normalized_type,
                bounceClassification: event.bounce_classification,
                occurredAt: event.occurred_at,
            });

            if (decision.apply) {
                await repositories.recipients.applyDeliveryFeedbackInScope(client, {
                    id: lockedRecipient.id,
                    tenantId: email.tenant_id,
                    organizationId: email.organization_id,
                    nextStatus: decision.nextStatus,
                    timestampField: decision.timestampField,
                    lastWebhookEventAt: event.occurred_at || new Date().toISOString(),
                });

                // Recompute message-level status honestly from ALL recipients (spec §28) --
                // only for a message that has actually reached a provider (repository-guarded).
                const statuses = await repositories.recipients.listStatusesByEmailInScope(client, { emailId: email.id, tenantId: email.tenant_id, organizationId: email.organization_id });
                const derivedMessageStatus = deriveMessageStatus(statuses);
                if (derivedMessageStatus && derivedMessageStatus !== email.status) {
                    const updatedMessage = await repositories.emails.setDeliveryFeedbackStatusInScope(client, { id: email.id, tenantId: email.tenant_id, organizationId: email.organization_id, status: derivedMessageStatus });
                    if (updatedMessage) {
                        await repositories.statusTransitions.append(client, {
                            emailId: email.id,
                            tenantId: email.tenant_id,
                            organizationId: email.organization_id,
                            fromStatus: email.status,
                            toStatus: derivedMessageStatus,
                            reason: "webhook_delivery_feedback",
                            actorType: "WEBHOOK",
                            userId: null,
                            requestId: null,
                            metadata: { webhook_event_id: event.id, recipient_id: lockedRecipient.id, normalized_type: event.normalized_type },
                        });
                    }
                }

                // Suppression policy (spec §15): HARD_BOUNCE and COMPLAINED
                // auto-suppress; SOFT_BOUNCE deliberately never does.
                if (decision.nextStatus === "BOUNCED" && event.bounce_classification === "HARD_BOUNCE") {
                    await suppressionService.suppressIfNotActive(client, {
                        tenantId: email.tenant_id,
                        organizationId: email.organization_id,
                        email: lockedRecipient.email_address,
                        reason: HARD_BOUNCE_REASON,
                        source: `webhook:${event.provider_code}`,
                        emailId: email.id,
                        recipientId: lockedRecipient.id,
                        webhookEventId: event.id,
                        providerConfigId: event.provider_config_id,
                        actorType: "WEBHOOK",
                    });
                } else if (decision.nextStatus === "COMPLAINED") {
                    await suppressionService.suppressIfNotActive(client, {
                        tenantId: email.tenant_id,
                        organizationId: email.organization_id,
                        email: lockedRecipient.email_address,
                        reason: COMPLAINT_REASON,
                        source: `webhook:${event.provider_code}`,
                        emailId: email.id,
                        recipientId: lockedRecipient.id,
                        webhookEventId: event.id,
                        providerConfigId: event.provider_config_id,
                        actorType: "WEBHOOK",
                    });
                }
            } else if (event.occurred_at) {
                // Rejected by precedence (stale/out-of-order or a terminal
                // conflict) -- still advance the reference timestamp if this
                // event is genuinely newer than what's recorded, so a FUTURE
                // stale event is judged against the most recent real
                // timestamp seen, not left comparing against something older.
                await repositories.recipients.bumpLastWebhookEventAtInScope(client, { id: lockedRecipient.id, tenantId: email.tenant_id, organizationId: email.organization_id, occurredAt: event.occurred_at });
            }

            await repositories.webhookEvents.markProcessed(client, { id: event.id, emailId: email.id, recipientId: lockedRecipient.id });
            logger.info("webhook_event.processed", { webhookEventId: event.id, emailId: email.id, recipientId: lockedRecipient.id, applied: decision.apply, reason: decision.reason });
        });
    };

    /** One poll tick: claim a bounded batch, process each independently -- one event's failure never blocks the batch (same philosophy as reconciliation.service.js). */
    const tick = async () => {
        const batch = await repositories.webhookEvents.claimBatchForProcessing(db, { limit: env.EMAIL_WEBHOOK_PROCESSOR_BATCH_SIZE });
        let processed = 0;
        let failed = 0;
        for (const event of batch) {
            try {
                await processOne(event);
                processed += 1;
            } catch (error) {
                failed += 1;
                const attemptNumber = event.processing_attempts + 1;
                const exhausted = attemptNumber >= env.EMAIL_WEBHOOK_MAX_PROCESSING_ATTEMPTS;
                const nextAttemptAt = exhausted ? null : new Date(Date.now() + nextAttemptDelayMs(attemptNumber));
                await repositories.webhookEvents.markFailed(db, { id: event.id, failureReason: error.message, nextAttemptAt });
                logger.error("webhook_event.processing_failed", { webhookEventId: event.id, attemptNumber, exhausted, error: error.message });
            }
        }
        if (batch.length) logger.info("webhook_processor.tick", { claimed: batch.length, processed, failed });
        return { claimed: batch.length, processed, failed };
    };

    return { tick, processOne };
};

module.exports = { createWebhookProcessorService };
