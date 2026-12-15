const { SCHEDULE_MS } = require("./retrySchedule");

/**
 * @param {number} failedAttemptNo the attempt number that just failed (1-based)
 * @param {number} maxAttempts EMAIL_RETRY_MAX_ATTEMPTS
 * @returns {boolean} true when failedAttemptNo has exhausted the retry budget
 */
const isTerminal = (failedAttemptNo, maxAttempts) => failedAttemptNo >= maxAttempts;

/**
 * Delay before the NEXT attempt, given the attempt number that just failed.
 * Uses the frozen table for failedAttemptNo within its range; beyond that
 * (only reachable if EMAIL_RETRY_MAX_ATTEMPTS > table length) continues the
 * same doubling pattern from the table's last entry, capped at maxDelayMs.
 * Jitter is added uniformly in [0, jitterMs) via an injectable random source
 * so unit tests can be fully deterministic.
 *
 * @param {number} failedAttemptNo attempt number that just failed (>= 1)
 * @param {{ schedule?: readonly number[], maxDelayMs?: number,
 *           jitterMs?: number, randomSource?: () => number }} [options]
 *   (baseDelayMs is accepted for symmetry with env naming but unused here --
 *   the table already encodes the base/doubling relationship; only the
 *   beyond-the-table fallback keeps doubling, from the table's own last value.)
 * @returns {number} delay in whole milliseconds (>= 0)
 */
const computeRetryDelayMs = (failedAttemptNo, { schedule = SCHEDULE_MS, maxDelayMs = 7200000, jitterMs = 15000, randomSource = Math.random } = {}) => {
    if (!Number.isInteger(failedAttemptNo) || failedAttemptNo < 1) {
        throw new RangeError("failedAttemptNo must be a positive integer");
    }

    let base;
    if (failedAttemptNo < schedule.length) {
        base = schedule[failedAttemptNo];
    } else {
        // Fallback beyond the frozen table: keep doubling from the table's
        // last step, one doubling per attempt past the table's end.
        const stepsPastTable = failedAttemptNo - (schedule.length - 1);
        base = Math.min(schedule[schedule.length - 1] * 2 ** stepsPastTable, maxDelayMs);
    }
    base = Math.min(base, maxDelayMs);

    const jitter = Math.floor(randomSource() * jitterMs);
    return base + jitter;
};

/**
 * @param {{ EMAIL_RETRY_MAX_ATTEMPTS: number, EMAIL_RETRY_BASE_DELAY_MS: number,
 *           EMAIL_RETRY_MAX_DELAY_MS: number, EMAIL_RETRY_JITTER_MS: number }} env
 * @param {{ randomSource?: () => number }} [overrides] test-only jitter source
 */
const createRetryPolicy = (env, { randomSource } = {}) => ({
    maxAttempts: env.EMAIL_RETRY_MAX_ATTEMPTS,
    isTerminal: (failedAttemptNo) => isTerminal(failedAttemptNo, env.EMAIL_RETRY_MAX_ATTEMPTS),
    nextRetryDelayMs: (failedAttemptNo) =>
        computeRetryDelayMs(failedAttemptNo, {
            baseDelayMs: env.EMAIL_RETRY_BASE_DELAY_MS,
            maxDelayMs: env.EMAIL_RETRY_MAX_DELAY_MS,
            jitterMs: env.EMAIL_RETRY_JITTER_MS,
            randomSource,
        }),
});

module.exports = { isTerminal, computeRetryDelayMs, createRetryPolicy };
