const test = require("node:test");
const assert = require("node:assert/strict");
const { sanitizeFilename } = require("../../src/utils/filenameSanitizer");

test("a normal filename passes through unchanged", () => {
    assert.equal(sanitizeFilename("invoice.pdf"), "invoice.pdf");
});

test("path separators are stripped -- only the last segment survives, never a client-supplied filesystem path", () => {
    assert.equal(sanitizeFilename("../../etc/passwd"), "passwd");
    assert.equal(sanitizeFilename("/etc/passwd"), "passwd");
    assert.equal(sanitizeFilename("C:\\Windows\\System32\\evil.exe"), "evil.exe");
    assert.equal(sanitizeFilename("a/b/c/report.csv"), "report.csv");
});

test("a bare '..' or '.' collapses to the default filename", () => {
    assert.equal(sanitizeFilename(".."), "attachment");
    assert.equal(sanitizeFilename("."), "attachment");
});

test("control characters and Content-Disposition-unsafe characters are replaced", () => {
    const result = sanitizeFilename('weird"name<>:|?*.txt');
    assert.ok(!/["<>:|?*]/.test(result));
});

test("empty, non-string, or entirely-stripped input falls back to a safe default, never empty", () => {
    assert.equal(sanitizeFilename(""), "attachment");
    assert.equal(sanitizeFilename(undefined), "attachment");
    assert.equal(sanitizeFilename(null), "attachment");
    assert.equal(sanitizeFilename(123), "attachment");
});

test("an excessively long filename is truncated, never rejected outright", () => {
    const result = sanitizeFilename("a".repeat(500) + ".pdf");
    assert.ok(result.length <= 200);
});
