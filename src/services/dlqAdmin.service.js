// DLQ list/detail/redrive (Phase 6 spec §15-25). Redrive is transactional
// PostgreSQL state work ONLY -- it never calls BullMQ's Queue.add() itself.
// It creates a PENDING email_outbox row; the existing, unchanged
// email-outbox publisher (Phase 3) is what actually enqueues the BullMQ
// job. PostgreSQL -> Outbox remains the one and only execution path.
const { AppError } = require("../errors/AppError");
const { createRepositories } = require("../repositories");
const { presentDlqEntry, presentEmail, presentRecipient, presentAttempt, presentTransition } = require("./emailQuery.service");
const { createProviderSelectionService, ProviderSelectionError } = require("./providerSelection.service");
const { PRIORITY_TO_QUEUE, JOB_NAMES, buildJobId } = require("../config/queues");

// Only a FAILED_TERMINAL message is redrive-eligible. This single check
// covers every state spec §17 lists as ineligible in one predicate: CANCELLED,
// ACCEPTED/DELIVERED, DELIVERY_UNKNOWN (ambiguous, spec §19 -- never
// blind-redriven), QUEUED/RETRY_WAIT/PROCESSING (already active) are all
// simply "not FAILED_TERMINAL".
const REDRIVE_ELIGIBLE_EMAIL_STATUS = "FAILED_TERMINAL";

/**
 * @param {{ env: object, logger: object, db: object, repositories?: object,
 *           providerSelectionServiceFactory?: (deps: { db: object, repositories: object }) => object }} deps
 */
const createDlqAdminService = ({ env, logger, db, repositories = createRepositories(), providerSelectionServiceFactory = createProviderSelectionService }) => {
    const defaultLimit = env.EMAIL_ADMIN_LIST_DEFAULT_LIMIT;
    const maxLimit = env.EMAIL_ADMIN_LIST_MAX_LIMIT;

    const listInScope = async ({ tenantId, organizationId, filters, page = 1, limit = defaultLimit }) => {
        const boundedLimit = Math.min(Math.max(1, limit), maxLimit);
        const boundedPage = Math.max(1, page);
        const offset = (boundedPage - 1) * boundedLimit;

        const [rows, total] = await Promise.all([
            repositories.dlq.listInScope(db, { tenantId, organizationId, filters, limit: boundedLimit, offset }),
            repositories.dlq.countInScope(db, { tenantId, organizationId, filters }),
        ]);

        return {
            items: rows.map(presentDlqEntry),
            pagination: { page: boundedPage, limit: boundedLimit, total, total_pages: Math.max(1, Math.ceil(total / boundedLimit)) },
        };
    };

    /**
     * DLQ detail (spec §16): the DLQ record plus its associated email,
     * recipients, latest attempts, and status transitions -- one call
     * instead of five, same reasoning as the existing message-detail
     * endpoint. Scoped by tenant_id + organization_id at every step, never
     * queried globally and compared afterward.
     */
    const getDetailInScope = async ({ id, tenantId, organizationId }) => {
        const dlqEntry = await repositories.dlq.findByIdInScope(db, { id, tenantId, organizationId });
        if (!dlqEntry) throw AppError.notFound("DLQ entry not found");

        const [email, recipients, attempts, transitions] = await Promise.all([
            repositories.emails.findByIdInScope(db, { id: dlqEntry.email_id, tenantId, organizationId }),
            repositories.recipients.listByEmailInScope(db, { emailId: dlqEntry.email_id, tenantId, organizationId }),
            repositories.deliveryAttempts.listByEmailInScope(db, { emailId: dlqEntry.email_id, tenantId, organizationId }),
            repositories.statusTransitions.listByEmailInScope(db, { emailId: dlqEntry.email_id, tenantId, organizationId }),
        ]);

        return {
            dlq: presentDlqEntry(dlqEntry),
            email: email ? presentEmail(email) : null,
            recipients: recipients.map(presentRecipient),
            attempts: attempts.map(presentAttempt),
            transitions: transitions.map(presentTransition),
        };
    };

    /**
     * Revalidates the email against CURRENT state before ever touching it
     * (spec §17) -- a redrive is never "set status QUEUED and hope". Every
     * check below either throws AppError (client-visible, safe) or lets the
     * caller proceed.
     */
    const assertRedriveEligible = async ({ client, dlqEntry, tenantId, organizationId }) => {
        if (dlqEntry.status !== "OPEN") {
            throw AppError.conflict(`DLQ entry ${dlqEntry.id} is not OPEN (current status: ${dlqEntry.status})`);
        }
        if (dlqEntry.redrive_count >= env.EMAIL_DLQ_MAX_REDRIVES) {
            throw AppError.unprocessable(`DLQ entry ${dlqEntry.id} has reached the maximum of ${env.EMAIL_DLQ_MAX_REDRIVES} redrives`);
        }

        // Row-locked within the same transaction as the later UPDATE (spec
        // §20/§21) so no other transaction can change the email's status
        // between this check and the redrive itself.
        const email = await repositories.emails.lockByIdInScope(client, { id: dlqEntry.email_id, tenantId, organizationId });
        if (!email) throw AppError.notFound("Email not found");

        // Single predicate covers every ineligible state spec §17 lists:
        // CANCELLED, ACCEPTED (never re-redrive a message that already
        // succeeded), DELIVERY_UNKNOWN (spec §19: ambiguous delivery must
        // NEVER be blind-redriven -- it may already have reached the
        // recipient), and any still-active state (QUEUED/RETRY_WAIT/
        // PROCESSING) that has no business being redriven at all.
        if (email.status !== REDRIVE_ELIGIBLE_EMAIL_STATUS) {
            throw AppError.conflict(`Email ${email.id} is not in a redrivable state (current status: ${email.status})`);
        }

        // Phase 7 boundary (spec §18): a TEMPLATE-mode message cannot be
        // safely rendered yet. Never fake a render just because a DLQ entry
        // exists -- reject with a clear, documented UNPROCESSABLE rather
        // than pretending to redrive it.
        if (email.content_mode !== "RAW") {
            throw AppError.unprocessable(`Email ${email.id} has content_mode ${email.content_mode}; only RAW content is redrivable until template rendering ships`);
        }

        // Reuses Phase 4's providerSelection.service.js UNCHANGED -- the
        // exact same provider/sender resolution + active/scope validation
        // the live executor performs, so "provider config still exists",
        // "provider active", "sender identity exists", "sender active", and
        // "current provider/sender scope" (spec §17) are all covered by one
        // call, never reimplemented here. Built against the SAME transaction
        // client the email row is locked on, not the pool, so this read is
        // part of the same atomic snapshot as the lock above.
        try {
            await providerSelectionServiceFactory({ db: client, repositories }).resolve({ email, tenantId, organizationId });
        } catch (error) {
            if (error instanceof ProviderSelectionError) {
                throw AppError.unprocessable(`Email ${email.id} is not currently redrivable: ${error.message}`);
            }
            throw error;
        }

        return email;
    };

    /**
     * @param {{ id: string, tenantId: string, organizationId: string, userId: string|null, actorType: string, requestId: string|null }} input
     */
    const redriveInScope = async ({ id, tenantId, organizationId, userId, actorType, requestId }) =>
        db.withTransaction(async (client) => {
            // Row lock first (spec §20's "lock DLQ record"): serializes two
            // concurrent redrive requests for the SAME entry so the second
            // one's eligibility check runs against the first one's outcome,
            // not a stale read.
            const dlqEntry = await repositories.dlq.lockByIdInScope(client, { id, tenantId, organizationId });
            if (!dlqEntry) throw AppError.notFound("DLQ entry not found");

            const email = await assertRedriveEligible({ client, dlqEntry, tenantId, organizationId });

            // Atomic OPEN -> REDRIVEN. Concurrency is enforced twice, by
            // design: the row lock above already serializes concurrent
            // callers, and this UPDATE's own WHERE status = 'OPEN' predicate
            // (matching every other state-guard in this codebase, e.g.
            // claimForProcessingInScope) is the actual, storage-level
            // guarantee that only one caller's redrive can ever succeed --
            // defense in depth, not redundant.
            const redrivenDlq = await repositories.dlq.redriveInScope(client, { id, tenantId, organizationId, redrivenByUserId: userId ?? null });
            if (!redrivenDlq) {
                // Lost a race that the row lock should have prevented --
                // report it exactly like a stale non-OPEN entry would be.
                throw AppError.conflict(`DLQ entry ${id} was redriven concurrently`);
            }

            // FAILED_TERMINAL -> RETRY_WAIT, due immediately (next_retry_at
            // = now). Deliberately NOT QUEUED: the worker's own fromStatus
            // derivation (emailWorker.service.js) assumes "attempt 1 can
            // only follow QUEUED; any later attempt can only follow
            // RETRY_WAIT" -- attempt_count here is already > 0 from the
            // original failed attempts, so RETRY_WAIT is the only status
            // that preserves that invariant unmodified. attempt_count
            // itself is never reset: it remains the true total number of
            // provider invocations ever made for this message, which
            // spec §7's message-list "attempt_count" column depends on
            // staying accurate.
            const nextRetryAt = new Date();
            const updatedEmail = await repositories.emails.markRedrivenToRetryWaitInScope(client, { id: email.id, tenantId, organizationId, nextRetryAt });
            if (!updatedEmail) throw new Error(`email ${email.id} was no longer FAILED_TERMINAL when redriving`);

            await repositories.statusTransitions.append(client, {
                emailId: email.id,
                tenantId,
                organizationId,
                fromStatus: "FAILED_TERMINAL",
                toStatus: "RETRY_WAIT",
                reason: "dlq_redrive",
                actorType: actorType || "SYSTEM",
                userId: userId ?? null,
                requestId,
                attemptNo: email.attempt_count,
                metadata: { dlq_entry_id: id },
            });

            // PostgreSQL -> Outbox remains the only execution path: a new
            // PENDING row, own stable job id, published by the UNCHANGED
            // outbox publisher exactly like any other retry cycle (spec
            // §20's "Publisher handles it normally" -- never Queue.add()
            // from here).
            const nextAttemptNo = email.attempt_count + 1;
            await repositories.outbox.insertPending(client, {
                emailId: email.id,
                tenantId,
                organizationId,
                queueName: email.queue_name || PRIORITY_TO_QUEUE[email.priority],
                jobName: JOB_NAMES.SEND_EMAIL,
                jobId: buildJobId.emailRetry(email.id, nextAttemptNo),
                payload: { email_id: email.id, tenant_id: tenantId, organization_id: organizationId, attempt_no: nextAttemptNo },
                availableAt: nextRetryAt,
            });

            logger.info("dlq.redriven", { dlqEntryId: id, emailId: email.id, tenantId, organizationId, redriveCount: redrivenDlq.redrive_count, userId: userId ?? null });
            return { dlq: presentDlqEntry(redrivenDlq), email: presentEmail(updatedEmail) };
        });

    return { listInScope, getDetailInScope, redriveInScope };
};

module.exports = { createDlqAdminService };
