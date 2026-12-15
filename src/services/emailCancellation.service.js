const { AppError } = require("../errors/AppError");
const { createRepositories } = require("../repositories");
const { CANCELLABLE_STATUSES } = require("../repositories/email.repository");

/**
 * Cancellation before provider submission. One transaction:
 *   lock message row in scope (FOR UPDATE)
 *   already CANCELLED      -> idempotent success, no new transition
 *   not in QUEUED/RETRY_WAIT -> 409 CONFLICT (submitted/terminal work cannot be recalled)
 *   else UPDATE message -> CANCELLED, recipients PENDING -> CANCELLED,
 *        outbox PENDING -> CANCELLED (row kept for audit), append transition
 *
 * Race with the Phase 3 publisher: the publisher's PUBLISHED update is
 * predicated on status = 'PENDING' and runs under its own row lock; either it
 * commits first (message already in flight -> the worker re-checks
 * email_messages.status before any provider call) or this cancel commits
 * first (row is CANCELLED -> publisher's predicate fails, nothing is queued).
 */
const createEmailCancellationService = ({ logger, db, repositories = createRepositories() }) => {
    /**
     * @param {{ id: string, scope: object, requestId: string, reason?: string }} input
     * @returns {Promise<{ emailId: string, status: 'CANCELLED', alreadyCancelled: boolean, outboxRowsVoided: number }>}
     */
    const cancel = async ({ id, scope, requestId, reason }) => {
        const outcome = await db.withTransaction(async (client) => {
            const message = await repositories.emails.lockByIdInScope(client, {
                id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
            });
            if (!message) throw AppError.notFound("Email not found");

            if (message.status === "CANCELLED") {
                return { emailId: message.id, status: "CANCELLED", alreadyCancelled: true, outboxRowsVoided: 0 };
            }
            if (!CANCELLABLE_STATUSES.includes(message.status)) {
                throw AppError.conflict(`Email cannot be cancelled in status ${message.status}`, [
                    { path: "status", message: `cancellable statuses: ${CANCELLABLE_STATUSES.join(", ")}` },
                ]);
            }

            const updated = await repositories.emails.markCancelledInScope(client, {
                id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
            });
            if (!updated) throw AppError.conflict("Email state changed concurrently; retry");

            const outboxRowsVoided = await repositories.outbox.cancelPendingByEmailInScope(client, {
                emailId: id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
            });
            await repositories.recipients.markCancelledByEmailInScope(client, {
                emailId: id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
            });
            await repositories.statusTransitions.append(client, {
                emailId: id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                fromStatus: message.status,
                toStatus: "CANCELLED",
                reason: reason || "cancelled_by_caller",
                actorType: scope.actorType,
                userId: scope.userId,
                requestId,
                metadata: { outbox_rows_voided: outboxRowsVoided },
            });

            return { emailId: updated.id, status: "CANCELLED", alreadyCancelled: false, outboxRowsVoided };
        });

        logger.info(outcome.alreadyCancelled ? "email.cancel.noop" : "email.cancel.committed", {
            requestId,
            emailId: outcome.emailId,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            userId: scope.userId,
            caller: scope.caller,
            outboxRowsVoided: outcome.outboxRowsVoided,
        });
        return outcome;
    };

    return { cancel };
};

module.exports = { createEmailCancellationService };
