const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeSmtpError } = require("../../src/providers/smtp/smtp.errorNormalizer");
const { classify } = require("../../src/retry/retryClassifier");
const { ProviderError } = require("../../src/providers/provider.errors");

test("network error codes normalize to a retryable classification", () => {
    for (const code of ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN"]) {
        const error = normalizeSmtpError(Object.assign(new Error("boom"), { code }));
        assert.ok(error instanceof ProviderError);
        assert.deepEqual(classify(error.toNormalizedError()), { errorClass: "RETRYABLE", retryable: true }, code);
    }
});

test("Nodemailer EAUTH / SMTP 535 normalizes to a PERMANENT config error, not a blind retry", () => {
    const error = normalizeSmtpError(Object.assign(new Error("bad creds"), { code: "EAUTH", responseCode: 535 }));
    assert.equal(error.type, "INVALID_PROVIDER_CONFIG");
    assert.deepEqual(classify(error.toNormalizedError()), { errorClass: "PERMANENT", retryable: false });
});

test("SMTP 421/450/451/452 normalize to RETRYABLE (transient per RFC 5321)", () => {
    for (const responseCode of [421, 450, 451, 452]) {
        const error = normalizeSmtpError(Object.assign(new Error("try later"), { responseCode }));
        assert.deepEqual(classify(error.toNormalizedError()), { errorClass: "RETRYABLE", retryable: true }, String(responseCode));
    }
});

test("SMTP 550/551/553 with a recipient-shaped message normalizes to INVALID_RECIPIENT (PERMANENT)", () => {
    const error = normalizeSmtpError(Object.assign(new Error("no such user"), { responseCode: 550, response: "550 5.1.1 No such user here" }));
    assert.equal(error.type, "INVALID_RECIPIENT");
    assert.deepEqual(classify(error.toNormalizedError()), { errorClass: "PERMANENT", retryable: false });
});

test("SMTP 553/554 with a sender-shaped message normalizes to INVALID_SENDER (PERMANENT)", () => {
    const error = normalizeSmtpError(Object.assign(new Error("sender rejected"), { responseCode: 553, response: "553 5.7.1 Sender address rejected" }));
    assert.equal(error.type, "INVALID_SENDER");
});

test("a connection closed mid-DATA with no response code normalizes to AMBIGUOUS, never guessed as retryable or permanent", () => {
    const error = normalizeSmtpError(Object.assign(new Error("connection closed"), { command: "DATA" }));
    assert.equal(error.ambiguous, true);
    assert.deepEqual(classify(error.toNormalizedError()), { errorClass: "AMBIGUOUS", retryable: false });
});

test("an unrecognized SMTP 5xx code (not explicitly mapped) is not force-classified permanent by the normalizer -- retryClassifier's own 5xx-permanent default decides", () => {
    const error = normalizeSmtpError(Object.assign(new Error("weird 5xx"), { responseCode: 599 }));
    assert.equal(error.type, undefined);
    assert.deepEqual(classify(error.toNormalizedError()), { errorClass: "PERMANENT", retryable: false });
});

test("an unrecognized error with no code/smtpCode falls through to retryClassifier's conservative retryable default", () => {
    const error = normalizeSmtpError(new Error("totally unknown failure"));
    assert.deepEqual(classify(error.toNormalizedError()), { errorClass: "RETRYABLE", retryable: true });
});
