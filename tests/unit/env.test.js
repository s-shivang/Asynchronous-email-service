const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv, loadDatabaseEnv, EnvValidationError, PROCESS_ROLES } = require("../../src/config/env");
const { testEnvSource, VALID_TOKEN } = require("../support/env");

const load = (overrides) => loadEnv({ source: testEnvSource(overrides), loadDotenv: false });

test("valid configuration loads with defaults applied", () => {
    const env = load({ PORT: "" });
    assert.equal(env.PORT, 9120);
    assert.equal(env.PROCESS_ROLE, "email-api");
    assert.equal(env.REDIS_KEY_PREFIX, "triostack:email:test");
    assert.equal(env.EMAIL_RETRY_MAX_ATTEMPTS, 6);
    assert.equal(env.EMAIL_BULK_CHUNK_SIZE, 250);
    assert.equal(env.INTERNAL_SERVICE_TOKEN, VALID_TOKEN);
    assert.equal(env.SMTP_HOST, "127.0.0.1");
    assert.equal(env.SMTP_PORT, 1025);
    assert.equal(env.SMTP_FROM_EMAIL, "noreply@example.com");
    assert.equal(env.EMAIL_SMTP_RATE_LIMIT_ENABLED, true);
    assert.ok(Object.isFrozen(env));
});

test("missing required variables fail validation and name the variable, never the value", () => {
    const source = testEnvSource();
    delete source.DATABASE_URL;
    delete source.INTERNAL_SERVICE_TOKEN;
    source.SMTP_FROM_EMAIL = "not-an-email";
    assert.throws(
        () => loadEnv({ source, loadDotenv: false }),
        (error) => {
            assert.ok(error instanceof EnvValidationError);
            const vars = error.issues.map((i) => i.variable);
            assert.ok(vars.includes("DATABASE_URL"));
            assert.ok(vars.includes("INTERNAL_SERVICE_TOKEN"));
            assert.ok(vars.includes("SMTP_FROM_EMAIL"));
            assert.ok(!error.message.includes("not-an-email"));
            return true;
        }
    );
});

test("SMTP_USERNAME and SMTP_PASSWORD must be paired when set", () => {
    assert.throws(() => load({ SMTP_USERNAME: "user" }), EnvValidationError);
    assert.throws(() => load({ SMTP_PASSWORD: "secret" }), EnvValidationError);
    const valid = load({ SMTP_USERNAME: "user", SMTP_PASSWORD: "secret" });
    assert.equal(valid.SMTP_USERNAME, "user");
    assert.equal(valid.SMTP_PASSWORD, "secret");
});

test("invalid port is rejected", () => {
    for (const port of ["abc", "70000", "-1", "80.5"]) {
        assert.throws(() => load({ PORT: port }), EnvValidationError, `PORT=${port}`);
    }
});

test("unsupported PROCESS_ROLE is rejected without echoing the value", () => {
    assert.throws(
        () => load({ PROCESS_ROLE: "email-mailer" }),
        (error) => {
            assert.ok(error instanceof EnvValidationError);
            const issue = error.issues.find((i) => i.variable === "PROCESS_ROLE");
            assert.ok(issue);
            assert.ok(issue.message.includes(PROCESS_ROLES.join(", ")));
            assert.ok(!issue.message.includes("email-mailer"));
            return true;
        }
    );
    for (const role of PROCESS_ROLES) assert.equal(load({ PROCESS_ROLE: role }).PROCESS_ROLE, role);
});

test("DATABASE_URL and REDIS_URL must use the right protocols", () => {
    assert.throws(() => load({ DATABASE_URL: "mysql://x@y/z" }), EnvValidationError);
    assert.throws(() => load({ REDIS_URL: "http://127.0.0.1:6379" }), EnvValidationError);
    assert.equal(load({ DATABASE_URL: "postgresql://u:p@h:5432/d" }).DATABASE_URL, "postgresql://u:p@h:5432/d");
    assert.equal(load({ REDIS_URL: "rediss://h:6380" }).REDIS_URL, "rediss://h:6380");
});

test("numeric tuning variables are validated", () => {
    assert.throws(() => load({ EMAIL_BULK_CHUNK_SIZE: "0" }), EnvValidationError);
    assert.throws(() => load({ EMAIL_WORKER_CONCURRENCY: "x" }), EnvValidationError);
    assert.equal(load({ EMAIL_OUTBOX_POLL_INTERVAL_MS: "250" }).EMAIL_OUTBOX_POLL_INTERVAL_MS, 250);
});

test("loadDatabaseEnv only needs DATABASE_URL (migration tooling)", () => {
    const env = loadDatabaseEnv({ source: { DATABASE_URL: "postgres://u:p@h:5440/triostack_email" } });
    assert.equal(env.DATABASE_CONNECT_TIMEOUT_MS, 5000);
    assert.throws(() => loadDatabaseEnv({ source: {} }), EnvValidationError);
});
