const { withTimeout } = require("./withTimeout");

/**
 * Ordered, idempotent shutdown. Closers run sequentially in the order they
 * were registered (HTTP server first, then queues, Redis, PostgreSQL, logger).
 * A second signal while a shutdown is in flight is ignored; the whole
 * sequence is bounded by timeoutMs, after which the process exits with 1.
 *
 * @param {{ logger: object, timeoutMs: number, exit?: (code:number)=>void }} options
 */
const createShutdownController = ({ logger, timeoutMs, exit = (code) => process.exit(code) }) => {
    const closers = [];
    let inFlight = null;
    let signalsBound = false;

    const register = (name, close) => {
        if (typeof close !== "function") throw new TypeError(`closer "${name}" must be a function`);
        closers.push({ name, close });
    };

    const runClosers = async () => {
        const results = [];
        for (const { name, close } of closers) {
            const startedAt = Date.now();
            try {
                await close();
                results.push({ name, ok: true, durationMs: Date.now() - startedAt });
                logger.info("shutdown.step", { step: name, ok: true, durationMs: Date.now() - startedAt });
            } catch (error) {
                results.push({ name, ok: false, durationMs: Date.now() - startedAt, error: error.message });
                logger.error("shutdown.step", { step: name, ok: false, error });
            }
        }
        return results;
    };

    /**
     * @param {string} reason
     * @param {{ exitCode?: number }} [options]
     * @returns {Promise<{ ok: boolean, results: Array, timedOut: boolean }>}
     */
    const shutdown = (reason, { exitCode = 0 } = {}) => {
        if (inFlight) {
            logger.warn("shutdown.duplicate-signal", { reason });
            return inFlight;
        }
        logger.info("shutdown.start", { reason, steps: closers.map((c) => c.name), timeoutMs });

        inFlight = (async () => {
            let results = [];
            let timedOut = false;
            try {
                results = await withTimeout(runClosers(), timeoutMs, "shutdown");
            } catch (error) {
                timedOut = true;
                logger.error("shutdown.timeout", { timeoutMs, error });
            }
            const ok = !timedOut && results.every((r) => r.ok);
            logger.info("shutdown.complete", { ok, timedOut, reason });
            const code = timedOut || !ok ? 1 : exitCode;
            exit(code);
            return { ok, results, timedOut };
        })();

        return inFlight;
    };

    const bindSignals = (proc = process) => {
        if (signalsBound) return;
        signalsBound = true;
        for (const signal of ["SIGTERM", "SIGINT"]) {
            proc.once(signal, () => {
                shutdown(signal);
            });
        }
    };

    return {
        register,
        shutdown,
        bindSignals,
        isShuttingDown: () => inFlight !== null,
        registeredSteps: () => closers.map((c) => c.name),
    };
};

module.exports = { createShutdownController };
