const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { buildSmtpConfig } = require("../../src/providers/smtp/smtp.config");
const { buildTransportOptions, createSmtpTransport } = require("../../src/providers/smtp/smtp.transportFactory");
const { testEnvSource } = require("../support/env");

test("buildSmtpConfig maps centralized env settings cleanly", () => {
    const env = loadEnv({
        source: testEnvSource({
            SMTP_HOST: "smtp.example.com",
            SMTP_PORT: "587",
            SMTP_SECURE: "false",
            SMTP_REQUIRE_TLS: "true",
            SMTP_USERNAME: "mailer",
            SMTP_PASSWORD: "secret",
            SMTP_FROM_EMAIL: "noreply@example.com",
            SMTP_FROM_NAME: "Acme Mailer",
            SMTP_TLS_SERVERNAME: "mail.example.com",
            SMTP_TLS_REJECT_UNAUTHORIZED: "true",
        }),
        loadDotenv: false,
    });

    const config = buildSmtpConfig(env);
    assert.equal(config.host, "smtp.example.com");
    assert.equal(config.port, 587);
    assert.equal(config.secure, false);
    assert.equal(config.requireTLS, true);
    assert.equal(config.username, "mailer");
    assert.equal(config.password, "secret");
    assert.deepEqual(config.tls, { servername: "mail.example.com", rejectUnauthorized: true });
    assert.deepEqual(config.from, { email: "noreply@example.com", displayName: "Acme Mailer" });
});

test("buildTransportOptions omits auth when credentials are unset (Mailpit dev mode) and preserves TLS options", () => {
    const env = loadEnv({ source: testEnvSource(), loadDotenv: false });
    const config = buildSmtpConfig(env);
    const options = buildTransportOptions(config);

    assert.equal(options.host, "127.0.0.1");
    assert.equal(options.port, 1025);
    assert.equal(options.auth, undefined);
    assert.equal(options.pool, false);
    assert.equal(options.tls.servername, "127.0.0.1");
    assert.equal(options.tls.rejectUnauthorized, true);
});

test("createSmtpTransport lazily constructs one transporter and closes it safely", () => {
    const env = loadEnv({ source: testEnvSource(), loadDotenv: false });
    let createdCount = 0;
    let closedCount = 0;
    const manager = createSmtpTransport({
        env,
        createTransport: () => {
            createdCount += 1;
            return {
                close: () => {
                    closedCount += 1;
                },
            };
        },
    });

    const first = manager.get();
    const second = manager.get();
    assert.equal(first, second);
    assert.equal(createdCount, 1);

    manager.close();
    manager.close();
    assert.equal(closedCount, 1);
});
