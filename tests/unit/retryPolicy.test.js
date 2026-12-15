const test = require("node:test");
const assert = require("node:assert/strict");
const { isTerminal, computeRetryDelayMs, createRetryPolicy } = require("../../src/retry/retryPolicy");
const { SCHEDULE_MS } = require("../../src/retry/retrySchedule");

const noJitter = () => 0;
const maxJitter = () => 0.999999;

test("frozen schedule matches the approved policy exactly", () => {
    assert.deepEqual(SCHEDULE_MS, [0, 30000, 120000, 600000, 1800000, 7200000]);
});

test("delay before each attempt matches the approved schedule (no jitter)", () => {
    assert.equal(computeRetryDelayMs(1, { randomSource: noJitter }), 30000); // before attempt 2
    assert.equal(computeRetryDelayMs(2, { randomSource: noJitter }), 120000); // before attempt 3
    assert.equal(computeRetryDelayMs(3, { randomSource: noJitter }), 600000); // before attempt 4
    assert.equal(computeRetryDelayMs(4, { randomSource: noJitter }), 1800000); // before attempt 5
    assert.equal(computeRetryDelayMs(5, { randomSource: noJitter }), 7200000); // before attempt 6
});

test("jitter is added in [0, jitterMs) and is deterministic under an injected source", () => {
    assert.equal(computeRetryDelayMs(1, { jitterMs: 15000, randomSource: noJitter }), 30000);
    assert.equal(computeRetryDelayMs(1, { jitterMs: 15000, randomSource: maxJitter }), 30000 + Math.floor(0.999999 * 15000));
    // Default random source (Math.random) still lands the total delay in range.
    const delay = computeRetryDelayMs(1, { jitterMs: 15000 });
    assert.ok(delay >= 30000 && delay < 45000);
});

test("beyond the table (higher EMAIL_RETRY_MAX_ATTEMPTS), delay keeps doubling from the table's last entry, capped at maxDelayMs", () => {
    // With a high enough cap, the doubling is actually observable...
    assert.equal(computeRetryDelayMs(6, { randomSource: noJitter, maxDelayMs: 100000000 }), 14400000);
    assert.equal(computeRetryDelayMs(7, { randomSource: noJitter, maxDelayMs: 100000000 }), 28800000);
    // ...but with the default (or any lower) cap, it's clamped back down --
    // this is what actually happens with EMAIL_RETRY_MAX_DELAY_MS's default.
    assert.equal(computeRetryDelayMs(6, { randomSource: noJitter }), 7200000);
    assert.equal(computeRetryDelayMs(7, { randomSource: noJitter, maxDelayMs: 7200000 }), 7200000);
});

test("failedAttemptNo must be a positive integer", () => {
    assert.throws(() => computeRetryDelayMs(0), RangeError);
    assert.throws(() => computeRetryDelayMs(-1), RangeError);
    assert.throws(() => computeRetryDelayMs(1.5), RangeError);
});

test("isTerminal: attempt number reaching or exceeding maxAttempts is terminal", () => {
    assert.equal(isTerminal(5, 6), false);
    assert.equal(isTerminal(6, 6), true);
    assert.equal(isTerminal(7, 6), true);
    assert.equal(isTerminal(1, 1), true);
});

test("createRetryPolicy wraps env config and an injectable random source", () => {
    const env = { EMAIL_RETRY_MAX_ATTEMPTS: 6, EMAIL_RETRY_BASE_DELAY_MS: 30000, EMAIL_RETRY_MAX_DELAY_MS: 7200000, EMAIL_RETRY_JITTER_MS: 0 };
    const policy = createRetryPolicy(env, { randomSource: noJitter });
    assert.equal(policy.maxAttempts, 6);
    assert.equal(policy.isTerminal(5), false);
    assert.equal(policy.isTerminal(6), true);
    assert.equal(policy.nextRetryDelayMs(1), 30000);
    assert.equal(policy.nextRetryDelayMs(5), 7200000);
});

test("full attempt 1..6 exhaustion walk matches the approved policy end to end", () => {
    const env = { EMAIL_RETRY_MAX_ATTEMPTS: 6, EMAIL_RETRY_BASE_DELAY_MS: 30000, EMAIL_RETRY_MAX_DELAY_MS: 7200000, EMAIL_RETRY_JITTER_MS: 0 };
    const policy = createRetryPolicy(env, { randomSource: noJitter });
    const delays = [];
    for (let attempt = 1; attempt <= 6; attempt += 1) {
        if (policy.isTerminal(attempt)) break;
        delays.push(policy.nextRetryDelayMs(attempt));
    }
    assert.deepEqual(delays, [30000, 120000, 600000, 1800000, 7200000]);
    assert.equal(policy.isTerminal(6), true);
});
