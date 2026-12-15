const test = require("node:test");
const assert = require("node:assert/strict");
const { classify } = require("../../src/retry/retryClassifier");

test("network timeout/reset/DNS codes classify as RETRYABLE", () => {
    for (const code of ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND", "ENETUNREACH", "EPIPE"]) {
        assert.deepEqual(classify({ code }), { errorClass: "RETRYABLE", retryable: true }, code);
    }
});

test("SMTP 421/450/451/452 classify as RETRYABLE", () => {
    for (const smtpCode of [421, 450, 451, 452]) {
        assert.deepEqual(classify({ smtpCode }), { errorClass: "RETRYABLE", retryable: true }, String(smtpCode));
    }
});

test("SMTP 5xx permanent rejections classify as PERMANENT", () => {
    for (const smtpCode of [550, 551, 552, 553, 554]) {
        assert.deepEqual(classify({ smtpCode }), { errorClass: "PERMANENT", retryable: false }, String(smtpCode));
    }
    assert.deepEqual(classify({ smtpCode: 599 }), { errorClass: "PERMANENT", retryable: false }); // unlisted 5xx still permanent
});

test("HTTP 429 and 5xx classify as RETRYABLE; 4xx (other than 429) classify as PERMANENT", () => {
    assert.deepEqual(classify({ httpStatus: 429 }), { errorClass: "RETRYABLE", retryable: true });
    for (const status of [500, 502, 503, 599]) {
        assert.deepEqual(classify({ httpStatus: status }), { errorClass: "RETRYABLE", retryable: true }, String(status));
    }
    for (const status of [400, 401, 403, 404, 422]) {
        assert.deepEqual(classify({ httpStatus: status }), { errorClass: "PERMANENT", retryable: false }, String(status));
    }
});

test("ambiguous flag always wins and never retries", () => {
    assert.deepEqual(classify({ ambiguous: true, code: "ETIMEDOUT" }), { errorClass: "AMBIGUOUS", retryable: false });
    assert.deepEqual(classify({ ambiguous: true, smtpCode: 421 }), { errorClass: "AMBIGUOUS", retryable: false });
});

test("policy types never retry and are distinguished from permanent", () => {
    for (const type of ["SUPPRESSED_RECIPIENT", "INVALID_TENANT_SCOPE", "UNAUTHORIZED_RAW_SEND", "SENDER_NOT_ALLOWED"]) {
        assert.deepEqual(classify({ type }), { errorClass: "POLICY", retryable: false }, type);
    }
});

test("explicit permanent types never retry", () => {
    for (const type of ["INVALID_RECIPIENT", "INVALID_SENDER", "INVALID_TEMPLATE", "INVALID_PROVIDER_CONFIG"]) {
        assert.deepEqual(classify({ type }), { errorClass: "PERMANENT", retryable: false }, type);
    }
});

test("unrecognized/unknown errors default to a conservative RETRYABLE (capped by the retry schedule, not infinite)", () => {
    assert.deepEqual(classify({}), { errorClass: "RETRYABLE", retryable: true });
    assert.deepEqual(classify(), { errorClass: "RETRYABLE", retryable: true });
    assert.deepEqual(classify({ code: "SOMETHING_NEW" }), { errorClass: "RETRYABLE", retryable: true });
});

test("precedence: ambiguous > policy > permanent-type > network code > smtp > http", () => {
    assert.equal(classify({ ambiguous: true, type: "INVALID_RECIPIENT" }).errorClass, "AMBIGUOUS");
    assert.equal(classify({ type: "SUPPRESSED_RECIPIENT", code: "ETIMEDOUT" }).errorClass, "POLICY");
    assert.equal(classify({ type: "INVALID_RECIPIENT", smtpCode: 421 }).errorClass, "PERMANENT");
});
