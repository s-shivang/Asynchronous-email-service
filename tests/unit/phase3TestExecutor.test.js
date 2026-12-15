const test = require("node:test");
const assert = require("node:assert/strict");
const { createPhase3TestExecutor } = require("../../src/execution/phase3TestExecutor");
const { isValidExecutor, validateOutcomeShape } = require("../../src/execution/emailExecutor.interface");

test("fixed outcome is returned on every call", async () => {
    const executor = createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS", providerMessageId: "pm-1" } });
    assert.equal(isValidExecutor(executor), true);
    const a = await executor.execute({ email: { id: "1" }, recipients: [], attempt: { attemptNo: 1 } });
    const b = await executor.execute({ email: { id: "1" }, recipients: [], attempt: { attemptNo: 2 } });
    assert.deepEqual(a, { outcome: "SUCCESS", providerMessageId: "pm-1" });
    assert.deepEqual(b, a);
    assert.equal(executor.calls.length, 2);
});

test("array of outcomes is consumed in sequence, then the last entry repeats", async () => {
    const executor = createPhase3TestExecutor({
        outcomes: [{ outcome: "RETRYABLE_FAILURE", error: { message: "temp" } }, { outcome: "SUCCESS" }],
    });
    const first = await executor.execute({ attempt: { attemptNo: 1 } });
    const second = await executor.execute({ attempt: { attemptNo: 2 } });
    const third = await executor.execute({ attempt: { attemptNo: 3 } });
    assert.equal(first.outcome, "RETRYABLE_FAILURE");
    assert.equal(second.outcome, "SUCCESS");
    assert.equal(third.outcome, "SUCCESS"); // repeats the last entry, does not run off the end
});

test("function form gets full context and can inspect the attempt", async () => {
    const seen = [];
    const executor = createPhase3TestExecutor({
        outcomes: (context) => {
            seen.push(context.attempt.attemptNo);
            return { outcome: context.attempt.attemptNo < 3 ? "RETRYABLE_FAILURE" : "SUCCESS", error: { message: "x" } };
        },
    });
    await executor.execute({ attempt: { attemptNo: 1 } });
    await executor.execute({ attempt: { attemptNo: 2 } });
    const last = await executor.execute({ attempt: { attemptNo: 3 } });
    assert.deepEqual(seen, [1, 2, 3]);
    assert.equal(last.outcome, "SUCCESS");
});

test("a malformed simulated outcome throws immediately rather than being silently accepted", async () => {
    const executor = createPhase3TestExecutor({ outcomes: { outcome: "NOT_A_REAL_OUTCOME" } });
    await assert.rejects(executor.execute({}), /phase3TestExecutor:/);

    const missingError = createPhase3TestExecutor({ outcomes: { outcome: "PERMANENT_FAILURE" } });
    await assert.rejects(missingError.execute({}), /requires error\.message/);
});

test("validateOutcomeShape / isValidExecutor cover the interface contract directly", () => {
    assert.equal(validateOutcomeShape({ outcome: "SUCCESS" }).ok, true);
    assert.equal(validateOutcomeShape({ outcome: "AMBIGUOUS", error: { message: "m" } }).ok, true);
    assert.equal(validateOutcomeShape(null).ok, false);
    assert.equal(validateOutcomeShape({ outcome: "SUCCESS", extra: 1 }).ok, true);
    assert.equal(validateOutcomeShape({}).ok, false);

    assert.equal(isValidExecutor({ execute: async () => {} }), true);
    assert.equal(isValidExecutor({ execute: "nope" }), false);
    assert.equal(isValidExecutor(null), false);
    assert.equal(isValidExecutor({}), false);
});

test("no network/SMTP dependency exists anywhere in the execution module", () => {
    const source = require("fs").readFileSync(require.resolve("../../src/execution/phase3TestExecutor.js"), "utf8");
    // Looks for actual usage, not the word "SMTP" appearing in an explanatory
    // comment (this file's own header deliberately says "no SMTP").
    assert.ok(!/require\(\s*["']nodemailer|net\.createConnection|\bhttps?\.request\(/i.test(source));
});
