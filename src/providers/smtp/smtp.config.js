// Centralized SMTP configuration builder. Reads trusted server settings from
// validated environment variables (Mailpit 127.0.0.1:1025 by default in dev).

/**
 * @param {object} env validated environment config from loadEnv()
 */
const buildSmtpConfig = (env) => ({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: Boolean(env.SMTP_SECURE),
    requireTLS: Boolean(env.SMTP_REQUIRE_TLS),
    username: env.SMTP_USERNAME,
    password: env.SMTP_PASSWORD,
    connectionTimeoutMs: env.SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeoutMs: env.SMTP_GREETING_TIMEOUT_MS,
    socketTimeoutMs: env.SMTP_SOCKET_TIMEOUT_MS,
    tls: {
        servername: env.SMTP_TLS_SERVERNAME || env.SMTP_HOST,
        rejectUnauthorized: env.SMTP_TLS_REJECT_UNAUTHORIZED !== false,
    },
    from: {
        email: env.SMTP_FROM_EMAIL,
        displayName: env.SMTP_FROM_NAME,
    },
});

module.exports = { buildSmtpConfig };
