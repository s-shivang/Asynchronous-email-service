/* eslint-disable no-console */
const { loadEnv, EnvValidationError } = require("./config/env");
const { createLogger } = require("./logging/logger");
const { createShutdownController } = require("./utils/gracefulShutdown");
const { getRole } = require("./roles");
const { version } = require("../package.json");

const main = async () => {
    let env;
    try {
        env = loadEnv();
    } catch (error) {
        // No logger yet: the message lists variable names and rules only.
        console.error(error instanceof EnvValidationError ? error.message : `Failed to load configuration: ${error.message}`);
        process.exit(1);
    }

    const logger = createLogger({ level: env.LOG_LEVEL, service: env.SERVICE_NAME, processRole: env.PROCESS_ROLE });
    const shutdown = createShutdownController({ logger, timeoutMs: env.SHUTDOWN_TIMEOUT_MS });
    shutdown.bindSignals(process);

    process.on("unhandledRejection", (reason) => {
        logger.error("process.unhandled-rejection", { error: reason });
        shutdown.shutdown("unhandledRejection", { exitCode: 1 });
    });
    process.on("uncaughtException", (error) => {
        logger.error("process.uncaught-exception", { error });
        shutdown.shutdown("uncaughtException", { exitCode: 1 });
    });

    let role;
    try {
        role = getRole(env.PROCESS_ROLE);
    } catch (error) {
        logger.error("startup.invalid-role", { error: { message: error.message } });
        process.exit(1);
    }

    logger.info("startup.begin", { version, nodeEnv: env.NODE_ENV, nodeVersion: process.version, pid: process.pid });
    try {
        await role.start({ env, logger, shutdown });
    } catch (error) {
        logger.error("startup.failed", { error });
        await shutdown.shutdown("startup-failure", { exitCode: 1 });
        return;
    }
    // Registered last so it runs last: everything else has finished logging.
    shutdown.register("logger", () => logger.flush());
    logger.info("startup.complete", { processRole: env.PROCESS_ROLE });
};

main();
