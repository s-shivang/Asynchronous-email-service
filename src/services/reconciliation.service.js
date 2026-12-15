// Stale-PROCESSING reconciliation (Phase 4 spec §44-49) -- the gap Phase 3
// documented but never closed: a worker that crashes mid-attempt leaves an
// email in PROCESSING forever with nothing to move it on. This service
// finds those rows and resolves each one using the durable
// "submission_started_at" marker to decide its fate, reusing Phase 3's
// existing deliveryAttempt.service.js mechanics EXACTLY -- no parallel
// retry/DLQ system:
//
//   Case A: no submission marker (the crash happened before the SMTP call,
//           or before the marker's own statement committed) -> the message
//           was never handed to a provider. Safe to treat as a normal
//           retryable failure: completes the orphaned attempt row as
//           RETRYABLE_FAILURE and reuses deliveryAttemptService.retryableFailure
//           (same retry-budget/backoff/DLQ-on-exhaustion logic Phase 3 already has).
//   Case B: a submission marker exists but no attempt outcome was ever
//           recorded -> the provider call may or may not have gone through.
//           Never guess: reuses deliveryAttemptService.ambiguousFailure,
//           landing on DELIVERY_UNKNOWN with no auto-resend, exactly like a
//           live AMBIGUOUS outcome would.
//   Case C: PROCESSING but not yet stale (updated_at within the staleness
//           window) -> untouched; a worker may still be actively handling it.
//   Case D: already terminal/final by the time reconciliation looks at it
//           (a concurrent worker finished first) -> the claim guard in
//           deliveryAttempt.service.js's UPDATE ... WHERE status = 'PROCESSING'
//           makes this a safe no-op; reconciliation never overwrites a
//           result another process already recorded.
const { createRepositories } = require("../repositories");
const { buildJobId } = require("../config/queues");

const RECONCILIATION_WORKER_ID = "reconciliation";

// Safety valve on cleanupIdempotency's own loop (see below): caps how many
// batches ONE tick will issue, so a huge backlog cannot make a single tick
// run unboundedly long -- the remainder is simply picked up by the next
// tick's own bounded run, exactly like the stale-PROCESSING/backlog scans
// above are naturally self-limiting by their own LIMIT 100 per tick.
const IDEMPOTENCY_CLEANUP_MAX_BATCHES_PER_TICK = 50;

/**
 * @param {{ env: object, logger: object, db: object, repositories?: object, deliveryAttemptService: object }} deps
 */
const createReconciliationService = ({ env, logger, db, repositories = createRepositories(), deliveryAttemptService }) => {
    const reconcileOne = async (email) => {
        const scope = { tenantId: email.tenant_id, organizationId: email.organization_id };
        const attempt = await repositories.deliveryAttempts.findLatestIncompleteByEmailInScope(db, { emailId: email.id, ...scope });

        if (!attempt) {
            // No incomplete attempt row exists at all -- nothing for
            // reconciliation to complete (e.g. the claim transaction itself
            // never finished). Leave it; the next poll re-evaluates it, and
            // an operator can inspect it via email_status_transitions.
            logger.warn("reconciliation.no_incomplete_attempt", { emailId: email.id, tenantId: email.tenant_id, organizationId: email.organization_id });
            return { emailId: email.id, action: "skipped_no_attempt" };
        }

        const dispatch = {
            attemptId: attempt.id,
            attemptNo: attempt.attempt_no,
            email,
            requestId: email.request_id,
            workerId: RECONCILIATION_WORKER_ID,
        };

        if (email.submission_started_at) {
            // Case B: the provider may have been invoked; its result is
            // unknown. Never auto-resend.
            await deliveryAttemptService.ambiguousFailure({
                ...dispatch,
                error: { message: "reconciliation: PROCESSING message was stale with a submission marker set; provider call outcome is unknown" },
            });
            logger.warn("reconciliation.ambiguous", { emailId: email.id, attemptNo: attempt.attempt_no });
            return { emailId: email.id, action: "delivery_unknown" };
        }

        // Case A: no marker -- the provider was never invoked for this
        // episode. Safe to treat exactly like a live retryable failure.
        await deliveryAttemptService.retryableFailure({
            ...dispatch,
            error: { code: "RECONCILIATION_STALE_NO_SUBMISSION", message: "reconciliation: PROCESSING message was stale with no submission marker; provider was never invoked for this attempt" },
        });
        logger.warn("reconciliation.retried", { emailId: email.id, attemptNo: attempt.attempt_no });
        return { emailId: email.id, action: "retried" };
    };

    /**
     * Phase 3 provider-disabled backlog recovery (spec §49): re-publish an
     * orphaned QUEUED message under a fresh outbox row + job id. Exactly-once
     * EXECUTION is guaranteed by PostgreSQL's claim guard
     * (claimForProcessingInScope's `WHERE status = ANY(CLAIMABLE_STATUSES)`),
     * not by outbox/job uniqueness -- if this sweep ever republishes the same
     * message twice (e.g. two overlapping ticks), only the FIRST resulting
     * job wins the claim; every later one observes status != QUEUED and
     * exits through emailWorker.service.js's existing "in_progress"/"final"
     * skip path, already proven safe in Phase 3. Once a row is claimed,
     * attempt_count becomes 1 and findProviderDisabledBacklog's own
     * predicate (attempt_count = 0) stops matching it, so the sweep is
     * naturally self-limiting.
     */
    const reconcileBacklogOne = async (email) => {
        const nonce = Date.now().toString(36);
        await repositories.outbox.insertPending(db, {
            emailId: email.id,
            tenantId: email.tenant_id,
            organizationId: email.organization_id,
            queueName: email.queue_name,
            jobName: "send-email",
            jobId: buildJobId.backlog(email.id, nonce),
            payload: { email_id: email.id, tenant_id: email.tenant_id, organization_id: email.organization_id, attempt_no: 1 },
            availableAt: new Date(),
        });
        logger.info("reconciliation.backlog_requeued", { emailId: email.id, tenantId: email.tenant_id, organizationId: email.organization_id });
        return { emailId: email.id, action: "backlog_requeued" };
    };

    const tickBacklog = async () => {
        const staleBeforeIso = new Date(Date.now() - env.EMAIL_PROCESSING_STALE_MS).toISOString();
        const candidates = await repositories.emails.findProviderDisabledBacklog(db, { staleBeforeIso, limit: 100 });
        if (!candidates.length) return { scanned: 0, actions: [] };

        const actions = [];
        for (const email of candidates) {
            try {
                actions.push(await reconcileBacklogOne(email));
            } catch (error) {
                logger.error("reconciliation.backlog_row_failed", { emailId: email.id, error: { message: error.message } });
            }
        }
        logger.info("reconciliation.backlog_tick", { scanned: candidates.length, actions: actions.length });
        return { scanned: candidates.length, actions };
    };

    /**
     * One pass: find stale PROCESSING rows and resolve each, then sweep the
     * provider-disabled backlog. Rows are processed sequentially and each
     * resolution is predicated on the email STILL being in the expected
     * state (the guards inside deliveryAttempt.service.js's own UPDATEs and
     * the outbox insert's own idempotent-by-construction reasoning above),
     * so a row finished by a live worker between the scan and this call is
     * a safe no-op (Case D).
     */
    const tick = async () => {
        const staleBeforeIso = new Date(Date.now() - env.EMAIL_PROCESSING_STALE_MS).toISOString();
        const staleRows = await repositories.emails.findStaleProcessing(db, { staleBeforeIso, limit: 100 });

        const actions = [];
        for (const email of staleRows) {
            try {
                actions.push(await reconcileOne(email));
            } catch (error) {
                logger.error("reconciliation.row_failed", { emailId: email.id, error: { message: error.message } });
            }
        }
        if (staleRows.length) logger.info("reconciliation.tick", { scanned: staleRows.length, actions: actions.length });

        const backlog = await tickBacklog();

        return { scanned: staleRows.length, actions, backlog };
    };

    /**
     * Phase 13 hardening (review finding: "idempotency TTL never enforced/
     * cleaned"): removes EXPIRED email_idempotency_keys reservations in
     * bounded batches (never one giant DELETE against a large table). This
     * is purely storage/namespace hygiene -- expiry-aware REUSE correctness
     * (replay vs. 409 vs. treat-as-new) is already guaranteed at reservation
     * time by idempotency.repository.js's FOR UPDATE logic regardless of
     * whether this cleanup has run yet, so a slow or delayed cleanup tick is
     * never a correctness risk, only a storage-growth one.
     */
    const cleanupIdempotency = async () => {
        const batchSize = env.EMAIL_IDEMPOTENCY_CLEANUP_BATCH_SIZE;
        let totalDeleted = 0;
        let batches = 0;
        while (batches < IDEMPOTENCY_CLEANUP_MAX_BATCHES_PER_TICK) {
            const deleted = await repositories.idempotency.deleteExpiredBatch(db, { limit: batchSize });
            totalDeleted += deleted;
            batches += 1;
            if (deleted < batchSize) break; // fewer than a full batch -- caught up for now
        }
        if (totalDeleted) logger.info("reconciliation.idempotency_cleanup", { totalDeleted, batches });
        return { totalDeleted, batches };
    };

    return { tick, reconcileOne, tickBacklog, reconcileBacklogOne, cleanupIdempotency };
};

module.exports = { createReconciliationService };
