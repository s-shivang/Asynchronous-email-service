const test = require("node:test");
const assert = require("node:assert/strict");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { redact, describeUrl, isSecretKey } = require("../../src/logging/redaction");

test("redact scrubs secret keys at any depth and credential-looking strings", () => {
    const out = redact({
        Authorization: "Bearer abc.def",
        nested: { smtp_password: "p@ss", apiKey: "k", list: [{ token: "t" }, "Bearer zzz"] },
        DATABASE_URL: "postgres://u:pw@h/db",
        note: "connect to redis://user:pw@host:6379 now",
        keepMe: "visible",
        nullSecret: null,
    });
    assert.equal(out.Authorization, "[REDACTED]");
    assert.equal(out.nested.smtp_password, "[REDACTED]");
    assert.equal(out.nested.apiKey, "[REDACTED]");
    assert.equal(out.nested.list[0].token, "[REDACTED]");
    assert.equal(out.nested.list[1], "Bearer [REDACTED]");
    assert.equal(out.DATABASE_URL, "[REDACTED]");
    assert.equal(out.note, "connect to redis://user:[REDACTED]@host:6379 now");
    assert.equal(out.keepMe, "visible");
    assert.equal(out.nullSecret, null);
});

test("redact handles errors, circular structures and depth", () => {
    const error = new Error("failed: password=abc at postgres://u:pw@h/db");
    error.code = "ECONNRESET";
    const circular = { a: 1 };
    circular.self = circular;
    const out = redact({ error, circular });
    assert.equal(out.error.name, "Error");
    assert.equal(out.error.code, "ECONNRESET");
    assert.ok(out.error.message.includes("[REDACTED]@h/db"));
    assert.ok(out.error.stack);
    assert.equal(out.circular.self, "[CIRCULAR]");
});

test("isSecretKey matches naming variants", () => {
    for (const key of ["authorization", "X-Api-Key", "smtpPassword", "SECRET_ENCRYPTION_KEY", "INTERNAL_SERVICE_TOKEN", "redisUrl", "clientSecret"]) {
        assert.equal(isSecretKey(key), true, key);
    }
    for (const key of ["tenantId", "subject", "status", "durationMs"]) assert.equal(isSecretKey(key), false, key);
});

test("describeUrl hides credentials", () => {
    assert.equal(describeUrl("postgres://triostack:secret@127.0.0.1:5440/triostack_email"), "postgres://triostack:[REDACTED]@127.0.0.1:5440/triostack_email");
    assert.equal(describeUrl("not a url"), "[REDACTED]");
});

test("logger writes one JSON line with service/role/bindings and honours level", () => {
    const sink = createMemorySink();
    const logger = createLogger({ level: "info", service: "svc", processRole: "email-api", sink });
    logger.debug("hidden");
    logger.info("hello", { tenantId: "1", password: "x" });
    const child = logger.child({ requestId: "r1", authorization: "Bearer t" });
    child.warn("child-line", { userId: null });

    const entries = sink.entries();
    assert.equal(entries.length, 2);
    assert.equal(entries[0].msg, "hello");
    assert.equal(entries[0].service, "svc");
    assert.equal(entries[0].processRole, "email-api");
    assert.equal(entries[0].level, "info");
    assert.equal(entries[0].tenantId, "1");
    assert.equal(entries[0].password, "[REDACTED]");
    assert.ok(entries[0].time);
    assert.equal(entries[1].requestId, "r1");
    assert.equal(entries[1].authorization, "[REDACTED]");
    assert.equal(entries[1].userId, null);
});

test("logger.flush resolves", async () => {
    const sink = createMemorySink();
    const logger = createLogger({ sink });
    logger.info("x");
    await logger.flush();
});
