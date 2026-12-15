// The provider execution boundary. This is the ONLY contract the worker
// pipeline (src/services/emailWorker.service.js) depends on -- it never
// imports Nodemailer, SMTP, or any provider SDK directly, and neither does
// any Phase 3 code. Phase 4 implements a real executor
// (src/execution/smtpEmailExecutor.js, via providers/smtp/smtp.adapter.js)
// satisfying this exact shape; Phase 3 ships only a deterministic test
// double (phase3TestExecutor.js) used exclusively by tests. The production
// worker role now wires smtpEmailExecutor.js via a per-message
// resolveExecutor (see docs/phase-4-smtp-provider.md "Execution boundary").
//
// @typedef {Object} EmailExecutionContext
// @property {object} email       the full email_messages row (repository shape, snake_case)
// @property {object[]} recipients the email_recipients rows for this email
// @property {{ attemptNo: number, emailId: string, tenantId: string, organizationId: string }} attempt
//
// @typedef {Object} EmailExecutionOutcome
// One of (Phase 4 adds the optional `provider`/`providerConfigId`/
// `recipientOutcome` fields -- deliveryAttempt.service.js reads them when
// present and falls back to Phase 3 behaviour when absent):
//   { outcome: "SUCCESS", providerMessageId?: string, providerResponseReference?: string,
//     provider?: string, providerConfigId?: string,
//     recipientOutcome?: { accepted: {email}[], rejected: {email,reason?}[] } }
//   { outcome: "RETRYABLE_FAILURE", error: { code?, smtpCode?, httpStatus?, type?, message }, provider?: string, providerConfigId?: string }
//   { outcome: "PERMANENT_FAILURE", error: { code?, smtpCode?, httpStatus?, type?, message }, provider?: string, providerConfigId?: string }
//   { outcome: "AMBIGUOUS", error: { message }, providerResponseReference?: string, provider?: string, providerConfigId?: string }
//
// @typedef {Object} EmailExecutor
// @property {(context: EmailExecutionContext) => Promise<EmailExecutionOutcome>} execute

const VALID_OUTCOMES = Object.freeze(["SUCCESS", "RETRYABLE_FAILURE", "PERMANENT_FAILURE", "AMBIGUOUS"]);

/**
 * Structural check used by the worker pipeline and by tests that build a
 * custom executor -- catches an integration mistake (wrong shape) before it
 * can masquerade as a provider failure.
 * @param {unknown} executor
 * @returns {executor is import('./emailExecutor.interface').EmailExecutor}
 */
const isValidExecutor = (executor) => Boolean(executor) && typeof executor.execute === "function";

/**
 * @param {unknown} outcome
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
const validateOutcomeShape = (outcome) => {
    if (!outcome || typeof outcome !== "object") return { ok: false, reason: "executor outcome must be an object" };
    if (!VALID_OUTCOMES.includes(outcome.outcome)) return { ok: false, reason: `executor outcome must be one of ${VALID_OUTCOMES.join(", ")}` };
    if (outcome.outcome !== "SUCCESS" && (!outcome.error || typeof outcome.error.message !== "string")) {
        return { ok: false, reason: `executor outcome "${outcome.outcome}" requires error.message` };
    }
    return { ok: true };
};

module.exports = { VALID_OUTCOMES, isValidExecutor, validateOutcomeShape };
