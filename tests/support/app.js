const http = require("http");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createApp } = require("../../src/app");
const { createReadinessService } = require("../../src/services/readiness.service");
const { testEnvSource } = require("./env");

/**
 * Build the real Express app with injectable readiness checks and an
 * in-memory log sink, then listen on an ephemeral port. Tests talk to it
 * over real HTTP with fetch, exactly like the BFF will.
 */
const buildTestApp = ({ envOverrides = {}, checks } = {}) => {
    const env = loadEnv({ source: testEnvSource({ PORT: "0", ...envOverrides }), loadDotenv: false });
    const sink = createMemorySink();
    const logger = createLogger({ level: "debug", service: env.SERVICE_NAME, processRole: env.PROCESS_ROLE, sink });
    const readiness = createReadinessService({
        logger,
        timeoutMs: env.READINESS_CHECK_TIMEOUT_MS,
        checks: checks || {
            database: async () => true,
            redis: async () => true,
            queues: async () => true,
        },
    });
    const app = createApp({ env, logger, readiness });
    return { app, env, logger, sink, readiness };
};

const startServer = (app) =>
    new Promise((resolve) => {
        const server = http.createServer(app);
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address();
            resolve({
                server,
                url: `http://127.0.0.1:${port}`,
                close: () => new Promise((done) => server.close(() => done())),
            });
        });
    });

/** Start a raw TCP-level HTTP request (for malformed bodies etc.). */
const rawRequest = (url, { method = "GET", path = "/", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
        const target = new URL(path, url);
        const req = http.request(
            { hostname: target.hostname, port: target.port, path: target.pathname, method, headers },
            (res) => {
                const chunks = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
            }
        );
        req.on("error", reject);
        if (body !== undefined) req.write(body);
        req.end();
    });

module.exports = { buildTestApp, startServer, rawRequest };
