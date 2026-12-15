const { describeUrl } = require("../logging/redaction");

/** pg.Pool options derived from validated env. */
const buildPoolConfig = (env) => ({
    connectionString: env.DATABASE_URL,
    max: env.DATABASE_POOL_MAX,
    connectionTimeoutMillis: env.DATABASE_CONNECT_TIMEOUT_MS,
    idleTimeoutMillis: 30000,
    allowExitOnIdle: false,
    application_name: `${env.SERVICE_NAME}:${env.PROCESS_ROLE}`,
});

/** Safe string for startup logs: credentials replaced. */
const describeDatabase = (env) => describeUrl(env.DATABASE_URL);

module.exports = { buildPoolConfig, describeDatabase };
