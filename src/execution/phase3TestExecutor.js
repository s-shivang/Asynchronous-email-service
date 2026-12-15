// Deterministic, test-only implementation of the EmailExecutor contract.
// Never wired into worker.role.js's production path -- see that file's
// header comment and docs/phase-3-queue-reliability.md "Phase 4 provider
// boundary". No network I/O, no SMTP, no real provider of any kind.
//
// Usage:
//   createPhase3TestExecutor({ outcomes: { outcome: "SUCCESS" } })                 // always succeeds
//   createPhase3TestExecutor({ outcomes: [{ outcome: "RETRYABLE_FAILURE", ... },   // per-call sequence,
//                                          { outcome: "SUCCESS" }] })              // last entry repeats after exhausted
//   createPhase3TestExecutor({ outcomes: (context) => ({ outcome: "SUCCESS" }) })  // full control (spies, per-recipient logic)
const { validateOutcomeShape } = require("./emailExecutor.interface");

/**
 * @param {{ outcomes: object | object[] | ((context: object) => object | Promise<object>) }} config
 * @returns {{ execute: (context: object) => Promise<object>, calls: object[] }}
 */
const createPhase3TestExecutor = ({ outcomes }) => {
    const calls = [];
    let callIndex = 0;

    const resolveOutcome = async (context) => {
        if (typeof outcomes === "function") return outcomes(context);
        if (Array.isArray(outcomes)) {
            const outcome = outcomes[Math.min(callIndex, outcomes.length - 1)];
            callIndex += 1;
            return outcome;
        }
        return outcomes;
    };

    const execute = async (context) => {
        calls.push(context);
        const outcome = await resolveOutcome(context);
        const shape = validateOutcomeShape(outcome);
        if (!shape.ok) throw new Error(`phase3TestExecutor: ${shape.reason}`);
        return outcome;
    };

    return { execute, calls };
};

module.exports = { createPhase3TestExecutor };
