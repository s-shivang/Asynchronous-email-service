// Structured JSON logger, one line per event, redacted centrally. Kept
// dependency-free on purpose (the closest peer service does the same); it
// exposes exactly what the service needs: levels, child bindings, a
// swappable sink for tests and a flush() hook for shutdown.
const { redact } = require("./redaction");

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

const createLogger = ({
    level = "info",
    service = "asynchronous-email-service",
    processRole = null,
    sink = process.stdout,
    bindings = {},
} = {}) => {
    const threshold = LEVELS[level] ?? LEVELS.info;

    const write = (levelName, message, meta) => {
        if (LEVELS[levelName] < threshold) return;

        const line = {
            time: new Date().toISOString(),
            level: levelName,
            service,
            ...(processRole ? { processRole } : {}),
            ...bindings,
            msg: message,
            ...(meta && typeof meta === "object" ? redact(meta) : {}),
        };

        let serialized;
        try {
            serialized = JSON.stringify(line);
        } catch {
            serialized = JSON.stringify({ time: line.time, level: levelName, service, msg: message, serializationError: true });
        }
        sink.write(`${serialized}\n`);
    };

    const logger = {
        level,
        debug: (message, meta) => write("debug", message, meta),
        info: (message, meta) => write("info", message, meta),
        warn: (message, meta) => write("warn", message, meta),
        error: (message, meta) => write("error", message, meta),
        child: (extra = {}) =>
            createLogger({ level, service, processRole, sink, bindings: { ...bindings, ...redact(extra) } }),
        // Resolves once everything written so far has been handed to the OS
        // (stdout is asynchronous for pipes/files).
        flush: () =>
            new Promise((resolve) => {
                if (typeof sink.write !== "function") return resolve();
                const done = sink.write("", () => resolve());
                if (done === false && typeof sink.once === "function") sink.once("drain", resolve);
            }),
    };

    return logger;
};

/** Sink that keeps lines in memory -- for tests. */
const createMemorySink = () => {
    const lines = [];
    return {
        lines,
        write: (chunk, callback) => {
            if (chunk) lines.push(String(chunk).trimEnd());
            if (callback) callback();
            return true;
        },
        entries: () => lines.filter(Boolean).map((line) => JSON.parse(line)),
        text: () => lines.join("\n"),
    };
};

module.exports = { createLogger, createMemorySink, LEVELS };
