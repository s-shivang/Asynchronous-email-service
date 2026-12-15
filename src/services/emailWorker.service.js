const { createRepositories } = require("../repositories");
const { parseEmailJobPayload } = require("../validators/emailJobPayload");
const { isValidExecutor } = require("../execution/emailExecutor.interface");

// Statuses a claimed-for-processing job can find the email already in when
// it loses the claim race (status no longer QUEUED/RETRY_WAIT) -- used only
// to pick a precise, non-noisy skip log; the claim itself is the real guard.
const SKIP_LABELS = Object.freeze({
    CANCELLED: "cancelled",
    FAILED_TERMINAL: "terminal",
    PROCESSING: "in_progress",
    DELIVERY_UNKNOWN: "ambiguous_already",
});
// Every other status the claim predicate excludes (ACCEPTED, DELIVERED,
// PARTIALLY_DELIVERED, BOUNCED, COMPLAINED, SUPPRESSED) is "already final".
const NAMED_SKIP_EVENTS = Object.freeze({ cancelled: "worker.skipped_cancelled", terminal: "worker.skipped_terminal" });

/**
 * Builds the BullMQ job processor shared by the critical and transactional
 * workers. PostgreSQL is consulted for every decision; the job payload is
 * treated as a pointer only (spec §10/§27). See
 * docs/phase-3-queue-reliability.md "Worker architecture" for the full
 * decision tree and docs/phase-3-queue-reliability.md "Phase 4 provider
 * boundary" for why `resolveExecutor` defaults to "no executor" in
 * production.
 *
 * @param {{ logger: object, db: object, repositories?: object,
 *           deliveryAttemptService: object, workerId: string,
 *           resolveExecutor?: (ctx: { queueName: string, tenantId: string, organizationId: string }) => Promise<object|null>|object|null }} deps
 */
const createEmailWorkerService = ({
    logger,
    db,
    repositories = createRepositories(),
    deliveryAttemptService,
    workerId,
    // Production default: no provider is registered until Phase 4. This is
    // the "feature-disabled" guard from spec §12/§55 -- a legitimate queued
    // email is left untouched (still QUEUED/RETRY_WAIT), never faked into a
    // send and never failed just because no adapter exists yet.
    resolveExecutor = () => null,
}) => {
    const logSkip = (reason, meta) => {
        logger.info(NAMED_SKIP_EVENTS[reason] || "worker.skipped", { reason, ...meta });
    };

    /**
     * @param {{ id: string, data: unknown }} job a BullMQ Job (only `id` and `data` are used)
     */
    const processJob = async (job) => {
        const parsed = parseEmailJobPayload(job.data);
        if (!parsed.ok) {
            // Malformed payload is a producer bug, not a message-level failure --
            // there is no valid emailId to act on. Let BullMQ record the job as
            // failed (single attempt, per DEFAULT_JOB_OPTIONS); nothing in
            // PostgreSQL is touched.
            logger.error("worker.invalid_payload", { jobId: job.id, reason: parsed.reason });
            throw new Error(`invalid email job payload: ${parsed.reason}`);
        }
        const { emailId, tenantId, organizationId, queueName, outboxId } = parsed.value;
        const log = logger.child({ emailId, tenantId, organizationId, queueName, outboxId, jobId: job.id, workerId });

        const executor = (await resolveExecutor({ queueName, tenantId, organizationId })) || null;
        if (!executor) {
            log.info("worker.execution_disabled", { note: "no provider executor registered; message left untouched in PostgreSQL" });
            return { skipped: "execution_disabled" };
        }
        if (!isValidExecutor(executor)) {
            throw new Error("resolveExecutor returned an object that does not satisfy the EmailExecutor interface");
        }

        // Claim + reserve the attempt number + record processing_started as
        // ONE transaction: all local DB writes, no network call in between,
        // so the window for a "claimed but nothing else recorded" crash is
        // as small as it can be made (see docs "Worker crash cases").
        const claim = await db.withTransaction(async (client) => {
            const claimed = await repositories.emails.claimForProcessingInScope(client, { id: emailId, tenantId, organizationId });
            if (!claimed) return { claimed: null };

            const attemptNo = claimed.attempt_count; // reserved atomically by the claim UPDATE
            // Deterministic from the invariant: attempt 1 can only follow QUEUED;
            // any later attempt can only follow a prior RETRY_WAIT.
            const fromStatus = attemptNo === 1 ? "QUEUED" : "RETRY_WAIT";

            const attempt = await repositories.deliveryAttempts.insertStarted(client, { emailId, tenantId, organizationId, attemptNo, workerId });
            await repositories.statusTransitions.append(client, {
                emailId,
                tenantId,
                organizationId,
                fromStatus,
                toStatus: "PROCESSING",
                reason: "processing_started",
                actorType: "SYSTEM",
                userId: null,
                requestId: claimed.request_id,
                attemptNo,
            });
            return { claimed, attempt, attemptNo };
        });

        if (!claim.claimed) {
            const current = await repositories.emails.findByIdInScope(db, { id: emailId, tenantId, organizationId });
            if (!current) {
                log.warn("worker.skipped", { reason: "not_found" });
                return { skipped: "not_found" };
            }
            const reason = SKIP_LABELS[current.status] || "final";
            logSkip(reason, { status: current.status });
            return { skipped: reason };
        }

        const { claimed: email, attempt, attemptNo } = claim;
        log.info("worker.started", { attemptNo, attemptId: attempt.id });
        log.debug("attempt.started", { attemptNo, attemptId: attempt.id });

        const allRecipients = await repositories.recipients.listByEmailInScope(db, { emailId, tenantId, organizationId });
        // Phase 10 (spec §20): a SUPPRESSED recipient (set at acceptance
        // time by emailAcceptance.service.js, or by a webhook-driven
        // suppression created after acceptance) must never reach the
        // provider -- filtered here as defense-in-depth on top of the
        // acceptance-time check, since this is the one place the actual
        // outbound recipient list is assembled.
        const recipients = allRecipients.filter((r) => r.status !== "SUPPRESSED");
        if (!recipients.length) {
            log.warn("worker.all_recipients_suppressed", { attemptNo, attemptId: attempt.id });
            return deliveryAttemptService.permanentFailure({
                attemptId: attempt.id,
                attemptNo,
                email,
                requestId: email.request_id,
                workerId,
                error: { message: "all recipients are suppressed" },
            });
        }

        let outcome;
        try {
            outcome = await executor.execute({ email, recipients, attempt: { attemptNo, emailId, tenantId, organizationId } });
        } catch (executorError) {
            // The executor itself threw instead of returning a classified
            // outcome. Whether its underlying call actually reached the
            // provider before throwing is unknowable here -- treating this as
            // AMBIGUOUS (never RETRYABLE) is the only choice that cannot
            // cause a duplicate real send.
            log.error("worker.executor_threw", { attemptNo, error: executorError.message });
            return deliveryAttemptService.ambiguousFailure({
                attemptId: attempt.id,
                attemptNo,
                email,
                requestId: email.request_id,
                workerId,
                error: { message: "executor raised an unexpected error" },
            });
        }

        const dispatch = { attemptId: attempt.id, attemptNo, email, requestId: email.request_id, workerId, provider: outcome.provider, providerConfigId: outcome.providerConfigId };
        switch (outcome.outcome) {
            case "SUCCESS":
                return deliveryAttemptService.success({ ...dispatch, providerMessageId: outcome.providerMessageId, providerResponseReference: outcome.providerResponseReference, recipientOutcome: outcome.recipientOutcome });
            case "RETRYABLE_FAILURE":
                log.warn("attempt.retryable_failure", { attemptNo });
                return deliveryAttemptService.retryableFailure({ ...dispatch, error: outcome.error });
            case "PERMANENT_FAILURE":
                return deliveryAttemptService.permanentFailure({ ...dispatch, error: outcome.error });
            case "AMBIGUOUS":
                return deliveryAttemptService.ambiguousFailure({ ...dispatch, error: outcome.error, providerResponseReference: outcome.providerResponseReference });
            default:
                log.error("worker.unrecognized_outcome", { attemptNo, outcome: outcome?.outcome });
                return deliveryAttemptService.ambiguousFailure({ ...dispatch, error: { message: "executor returned an unrecognized outcome" } });
        }
    };

    return { processJob };
};

module.exports = { createEmailWorkerService, SKIP_LABELS };
