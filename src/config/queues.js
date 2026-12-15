// Queue contracts frozen in docs/architecture.md §7. Names are short; the
// Redis namespace comes from BullMQ's `prefix` (REDIS_KEY_PREFIX), so the
// keys on the wire are e.g. `triostack:email:email-critical:wait`.
const QUEUE_NAMES = Object.freeze({
    CRITICAL: "email-critical",
    TRANSACTIONAL: "email-transactional",
    BULK: "email-bulk",
    DLQ: "email-dlq",
});

const ALL_QUEUE_NAMES = Object.freeze(Object.values(QUEUE_NAMES));

const JOB_NAMES = Object.freeze({
    SEND_EMAIL: "send-email",
    SEND_BULK_CHUNK: "send-bulk-chunk",
    DLQ_NOTIFY: "dlq-notify",
});

/** priority (API contract) -> queue */
const PRIORITY_TO_QUEUE = Object.freeze({
    critical: QUEUE_NAMES.CRITICAL,
    transactional: QUEUE_NAMES.TRANSACTIONAL,
    bulk: QUEUE_NAMES.BULK,
});

// Stable job ids: BullMQ ignores a second add() for an id that is still
// waiting/active/delayed, which (with the outbox PUBLISHED mark) is what
// makes publishing idempotent in Phase 3.
//
// Hyphen-delimited, NOT colon-delimited: BullMQ's Job constructor rejects a
// custom jobId containing a single ':' outright (`split(':').length !== 3`
// throws "Custom Id cannot contain :" -- the exemption exists only for its
// own internal 3-segment repeatable-job ids, not for application ids). This
// was discovered in Phase 3 when jobs were first actually added to real
// BullMQ queues; Phase 1/2 never called Queue.add() so it stayed latent.
const buildJobId = Object.freeze({
    // First-attempt outbox row for an email (written once, at acceptance).
    email: (emailId) => `email-${String(emailId)}`,
    // Each retry cycle gets its OWN outbox row and its own stable job id,
    // scoped by the attempt number it is about to make. This is required,
    // not cosmetic: reusing the first attempt's id across retries would
    // collide with the (possibly still-cached-as-completed) first job in
    // Redis, and BullMQ silently no-ops an add() for an id that already
    // exists -- reusing it could drop a real retry publish. attemptNo
    // strictly increases per email, so this id is never reused.
    emailRetry: (emailId, attemptNo) => `email-${String(emailId)}-retry-${String(attemptNo)}`,
    bulkChunk: (chunkId) => `bulk-chunk-${String(chunkId)}`,
    dlq: (entryId) => `dlq-${String(entryId)}`,
    // Phase 4 backlog recovery (reconciliation.service.js): re-publishes a
    // message orphaned by Phase 3's "no provider registered" window under a
    // FRESH id -- reusing buildJobId.email() here would collide with the
    // original (already-completed-and-removed, but potentially still
    // Redis-resident) job and silently no-op, exactly the bug documented in
    // tests/integration/emailWorker.test.js's test.before().
    backlog: (emailId, nonce) => `email-${String(emailId)}-backlog-${String(nonce)}`,
});

const DEFAULT_JOB_OPTIONS = Object.freeze({
    // Retries are driven by the worker + delivery_attempts table (Phase 3),
    // not by BullMQ's own attempts, so a job is a single execution.
    attempts: 1,
    removeOnComplete: { age: 24 * 3600, count: 5000 },
    removeOnFail: { age: 7 * 24 * 3600 },
});

const buildQueueOptions = (env, connection) => ({
    connection,
    prefix: env.REDIS_KEY_PREFIX,
    defaultJobOptions: { ...DEFAULT_JOB_OPTIONS },
});

module.exports = { QUEUE_NAMES, ALL_QUEUE_NAMES, JOB_NAMES, PRIORITY_TO_QUEUE, buildJobId, DEFAULT_JOB_OPTIONS, buildQueueOptions };
