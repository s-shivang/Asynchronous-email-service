// Valid configuration for unit tests. loadEnv() is fed this object directly
// so no .env on disk can influence a test run.
const VALID_TOKEN = "unit-test-internal-service-token-0123456789";
const NOTIFICATION_TOKEN = "unit-test-notification-service-token-987654";
const IDENTITY_TOKEN = "unit-test-identity-service-token-1122334455";
const VALID_KEY = "a".repeat(64);

const testEnvSource = (overrides = {}) => ({
    NODE_ENV: "test",
    PORT: "0",
    PROCESS_ROLE: "email-api",
    LOG_LEVEL: "debug",
    DATABASE_URL: "postgres://user:secret-db-pass@127.0.0.1:5440/triostack_email",
    REDIS_URL: "redis://127.0.0.1:6390",
    REDIS_KEY_PREFIX: "triostack:email:test",
    INTERNAL_SERVICE_TOKEN: VALID_TOKEN,
    SECRET_ENCRYPTION_KEY: VALID_KEY,
    READINESS_CHECK_TIMEOUT_MS: "200",
    STARTUP_DEPENDENCY_TIMEOUT_MS: "300",
    SHUTDOWN_TIMEOUT_MS: "1000",
    ...overrides,
});

module.exports = { testEnvSource, VALID_TOKEN, NOTIFICATION_TOKEN, IDENTITY_TOKEN, VALID_KEY };
