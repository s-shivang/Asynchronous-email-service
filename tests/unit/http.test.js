const test = require("node:test");
const assert = require("node:assert/strict");
const { buildTestApp, startServer, rawRequest } = require("../support/app");
const { VALID_TOKEN } = require("../support/env");

const AUTH_SCOPE = { Authorization: `Bearer ${VALID_TOKEN}`, "X-Tenant-Id": "1", "X-Organization-Id": "2" };

test("request id: incoming X-Request-Id preserved, missing one generated, invalid one replaced", async () => {
    const ctx = buildTestApp();
    const server = await startServer(ctx.app);
    try {
        const kept = await fetch(`${server.url}/health`, { headers: { "X-Request-Id": "bff-req-123" } });
        assert.equal(kept.headers.get("x-request-id"), "bff-req-123");

        const generated = await fetch(`${server.url}/health`);
        const id = generated.headers.get("x-request-id");
        assert.match(id, /^[0-9a-f-]{36}$/);

        const replaced = await fetch(`${server.url}/health`, { headers: { "X-Request-Id": "bad id with spaces" } });
        assert.notEqual(replaced.headers.get("x-request-id"), "bad id with spaces");

        // Every access-log line carries the request id.
        const entries = ctx.sink.entries().filter((e) => e.msg === "http.request");
        assert.ok(entries.length >= 3);
        assert.ok(entries.every((e) => typeof e.requestId === "string" && e.requestId.length > 0));
        assert.ok(entries.some((e) => e.requestId === "bff-req-123"));
    } finally {
        await server.close();
    }
});

test("/health returns 200 even when every readiness dependency fails", async () => {
    const ctx = buildTestApp({
        checks: {
            database: async () => {
                throw new Error("db down");
            },
            redis: async () => {
                throw new Error("redis down");
            },
            queues: async () => {
                throw new Error("queues down");
            },
        },
    });
    const server = await startServer(ctx.app);
    try {
        const res = await fetch(`${server.url}/health`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.success, true);
        assert.equal(body.data.service, "asynchronous-email-service");
        assert.equal(body.data.status, "healthy");
        assert.equal(body.data.processRole, "email-api");
        assert.equal(res.headers.get("x-powered-by"), null);
    } finally {
        await server.close();
    }
});

const readyWith = async (checks) => {
    const ctx = buildTestApp({ checks });
    const server = await startServer(ctx.app);
    try {
        const res = await fetch(`${server.url}/ready`);
        return { status: res.status, body: await res.json(), logs: ctx.sink.text() };
    } finally {
        await server.close();
    }
};
const ok = async () => true;
const fail = (what) => async () => {
    throw new Error(`${what} unreachable at postgres://user:hunter2@db:5432/x`);
};
const hang = () => new Promise(() => {});

test("/ready -> 200 when database, redis and queues are healthy", async () => {
    const { status, body } = await readyWith({ database: ok, redis: ok, queues: ok });
    assert.equal(status, 200);
    assert.deepEqual(body, { success: true, data: { ready: true, checks: { database: true, redis: true, queues: true } } });
});

test("/ready -> 503 when database unavailable; failure details never reach the client", async () => {
    const { status, body, logs } = await readyWith({ database: fail("db"), redis: ok, queues: ok });
    assert.equal(status, 503);
    assert.equal(body.success, false);
    assert.equal(body.error.code, "SERVICE_NOT_READY");
    assert.deepEqual(body.error.checks, { database: false, redis: true, queues: true });
    assert.ok(body.error.requestId);
    assert.ok(!JSON.stringify(body).includes("hunter2"));
    assert.ok(!JSON.stringify(body).includes("unreachable"));
    assert.ok(logs.includes("readiness.failed"));
    assert.ok(!logs.includes("hunter2")); // redaction of url credentials in logs
});

test("/ready -> 503 when redis unavailable", async () => {
    const { status, body } = await readyWith({ database: ok, redis: fail("redis"), queues: ok });
    assert.equal(status, 503);
    assert.deepEqual(body.error.checks, { database: true, redis: false, queues: true });
});

test("/ready -> 503 when queues unavailable", async () => {
    const { status, body } = await readyWith({ database: ok, redis: ok, queues: fail("queues") });
    assert.equal(status, 503);
    assert.deepEqual(body.error.checks, { database: true, redis: true, queues: false });
});

test("/ready -> 503 when a check hangs (bounded by READINESS_CHECK_TIMEOUT_MS)", async () => {
    const startedAt = Date.now();
    const { status, body } = await readyWith({ database: hang, redis: ok, queues: ok });
    assert.equal(status, 503);
    assert.equal(body.error.checks.database, false);
    assert.ok(Date.now() - startedAt < 2000);
});

// Phase 13 fix: readiness checks can now be marked `{ check, required: false }`
// -- api.role.js uses this for redis/queues (acceptance never depends on
// Redis, so a Redis outage must never pull email-api out of rotation). This
// is the generic readiness-service-level proof; the real api.role wiring is
// proven end to end in tests/integration/sendApi.test.js's "Redis outage" test.
test("/ready -> 200 (not 503) when only a check marked required:false fails -- still visible in checks", async () => {
    const { status, body, logs } = await readyWith({ database: ok, redis: { check: fail("redis"), required: false }, queues: { check: fail("queues"), required: false } });
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.deepEqual(body.data.checks, { database: true, redis: false, queues: false });
    // Still logged for operator visibility, even though it didn't flip readiness.
    assert.ok(logs.includes("readiness.failed"));
});

test("/ready -> 503 when a REQUIRED check fails even if an optional one also fails at the same time", async () => {
    const { status, body } = await readyWith({ database: fail("db"), redis: { check: fail("redis"), required: false }, queues: ok });
    assert.equal(status, 503);
    assert.deepEqual(body.error.checks, { database: false, redis: false, queues: true });
});

test("unknown route -> structured 404 with request id", async () => {
    const ctx = buildTestApp();
    const server = await startServer(ctx.app);
    try {
        const res = await fetch(`${server.url}/nope/nothing`);
        assert.equal(res.status, 404);
        const body = await res.json();
        assert.equal(body.success, false);
        assert.equal(body.error.code, "NOT_FOUND");
        assert.equal(body.error.message, "Route not found");
        assert.equal(body.error.requestId, res.headers.get("x-request-id"));
    } finally {
        await server.close();
    }
});

test("unexpected error -> structured 500 without stack trace, logged with stack", async () => {
    const ctx = buildTestApp();
    // Inject a throwing route behind the real error handler by rebuilding the stack.
    const express = require("express");
    const { errorHandler } = require("../../src/middleware/errorHandler.middleware");
    const { requestId } = require("../../src/middleware/requestId.middleware");
    const app = express();
    app.use(requestId());
    app.get("/boom", () => {
        throw new Error("SELECT * FROM secrets WHERE password = 'hunter2'");
    });
    app.use(errorHandler({ logger: ctx.logger }));
    const server = await startServer(app);
    try {
        const res = await fetch(`${server.url}/boom`);
        assert.equal(res.status, 500);
        const text = await res.text();
        const body = JSON.parse(text);
        assert.equal(body.error.code, "INTERNAL_ERROR");
        assert.equal(body.error.message, "Unexpected internal error");
        assert.ok(!text.includes("hunter2"));
        assert.ok(!text.includes("SELECT"));
        assert.ok(!text.includes("at "));
        const logged = ctx.sink.entries().find((e) => e.msg === "request.unhandled-error");
        assert.ok(logged);
        assert.ok(logged.error.stack);
    } finally {
        await server.close();
    }
});

test("AppError.retryAfterSeconds becomes a real Retry-After header (Phase 13: rate limiting)", async () => {
    const express = require("express");
    const { errorHandler } = require("../../src/middleware/errorHandler.middleware");
    const { requestId } = require("../../src/middleware/requestId.middleware");
    const { AppError } = require("../../src/errors/AppError");
    const { createLogger, createMemorySink } = require("../../src/logging/logger");
    const app = express();
    app.use(requestId());
    app.get("/throttled", (req, res, next) => next(AppError.emailRateLimited("Email sending rate limit exceeded for this tenant/organization", { retryAfterSeconds: 30 })));
    app.get("/not-throttled", (req, res, next) => next(AppError.notFound("nope")));
    app.use(errorHandler({ logger: createLogger({ sink: createMemorySink(), level: "debug" }) }));
    const server = await startServer(app);
    try {
        const res = await fetch(`${server.url}/throttled`);
        assert.equal(res.status, 429);
        assert.equal(res.headers.get("retry-after"), "30");
        const body = await res.json();
        assert.equal(body.error.code, "EMAIL_RATE_LIMITED");

        const other = await fetch(`${server.url}/not-throttled`);
        assert.equal(other.headers.get("retry-after"), null);
    } finally {
        await server.close();
    }
});

test("malformed JSON -> 400 VALIDATION_ERROR; oversized body -> 413", async () => {
    const ctx = buildTestApp({ envOverrides: { HTTP_BODY_LIMIT: "1kb" } });
    const server = await startServer(ctx.app);
    try {
        const bad = await rawRequest(server.url, {
            method: "POST",
            path: "/internal/context",
            headers: { ...AUTH_SCOPE, "Content-Type": "application/json" },
            body: "{ not json",
        });
        assert.equal(bad.status, 400);
        assert.equal(JSON.parse(bad.text).error.code, "VALIDATION_ERROR");

        const big = await rawRequest(server.url, {
            method: "POST",
            path: "/internal/context",
            headers: { ...AUTH_SCOPE, "Content-Type": "application/json" },
            body: JSON.stringify({ pad: "x".repeat(4096) }),
        });
        assert.equal(big.status, 413);
        assert.equal(JSON.parse(big.text).error.code, "PAYLOAD_TOO_LARGE");
    } finally {
        await server.close();
    }
});

test("security headers present, no framework fingerprint", async () => {
    const ctx = buildTestApp();
    const server = await startServer(ctx.app);
    try {
        const res = await fetch(`${server.url}/health`);
        assert.equal(res.headers.get("x-powered-by"), null);
        assert.equal(res.headers.get("x-content-type-options"), "nosniff");
        assert.equal(res.headers.get("access-control-allow-origin"), null);
    } finally {
        await server.close();
    }
});
