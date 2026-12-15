// Runs against the Docker Compose dependencies (docker compose up -d).
// Enabled only with INTEGRATION_TESTS=1 so `npm test` stays infrastructure-free.
//   INTEGRATION_TESTS=1 npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const migrate = require("../../src/db/migrate");
const { createRedisConnection } = require("../../src/queue/connection");
const { createQueueRegistry } = require("../../src/queue/queueFactory");
const { createReadinessService } = require("../../src/services/readiness.service");
const { createShutdownController } = require("../../src/utils/gracefulShutdown");
const { getRole } = require("../../src/roles");
const { testEnvSource } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";

const env = enabled
    ? loadEnv({
          source: testEnvSource({
              DATABASE_URL: process.env.DATABASE_URL,
              REDIS_URL: process.env.REDIS_URL,
              REDIS_KEY_PREFIX: "triostack:email:itest",
              STARTUP_DEPENDENCY_TIMEOUT_MS: "5000",
              READINESS_CHECK_TIMEOUT_MS: "2000",
          }),
          loadDotenv: false,
      })
    : null;
const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });

test("migrations: up is idempotent, status reports applied, down reverts the latest, up re-applies", { skip }, async () => {
    const client = new Client({ connectionString: env.DATABASE_URL });
    await client.connect();
    try {
        const first = await migrate.up(client, { log: () => {} });
        const again = await migrate.up(client, { log: () => {} });
        assert.deepEqual(again.applied, []);
        const report = await migrate.status(client);
        assert.ok(report.applied.some((m) => m.name === "001_service_foundation.sql"));
        assert.deepEqual(report.pending, []);
        assert.deepEqual(report.drift, []);
        assert.equal(await migrate.isUpToDate(client), true);

        const fn = await client.query("SELECT 1 FROM pg_proc WHERE proname = 'email_set_updated_at'");
        assert.equal(fn.rowCount, 1);

        // Revert whichever migration is currently last (this file must not
        // assume a fixed migration count -- Phase 2+ adds more), then restore.
        const lastApplied = report.applied[report.applied.length - 1].name;
        const reverted = await migrate.down(client, { log: () => {} });
        assert.equal(reverted.reverted, lastApplied);
        const restored = await migrate.up(client, { log: () => {} });
        assert.deepEqual(restored.applied, [lastApplied]);
        assert.equal(await migrate.isUpToDate(client), true);
        assert.ok(first);
    } finally {
        await client.end();
    }
});

test("database wrapper: ping, transaction commit/rollback", { skip }, async () => {
    const db = createDatabase({ env, logger });
    try {
        assert.equal(await db.ping(), true);
        const value = await db.withTransaction(async (client) => (await client.query("SELECT 41 + 1 AS v")).rows[0].v);
        assert.equal(value, 42);
        await assert.rejects(
            db.withTransaction(async () => {
                throw new Error("rollback me");
            }),
            /rollback me/
        );
    } finally {
        await db.close();
    }
});

test("redis + BullMQ: connection, four namespaced queues, readiness true, no jobs enqueued", { skip }, async () => {
    const redis = createRedisConnection({ env, logger, name: "itest" });
    const queues = createQueueRegistry({ env, logger, connection: redis });
    try {
        await redis.connect();
        await queues.init();
        assert.equal(await redis.ping(), true);
        assert.equal(await queues.ping(), true);
        for (const queue of queues.all()) {
            const counts = await queue.getJobCounts("waiting", "active", "delayed", "failed");
            for (const state of ["waiting", "active", "delayed", "failed"]) {
                assert.equal(counts[state], 0, `${queue.name}.${state}`);
            }
            assert.equal(queue.opts.prefix, "triostack:email:itest");
        }
        const keys = await redis.client.keys("triostack:email:itest:*");
        assert.ok(keys.every((k) => k.startsWith("triostack:email:itest:")));

        const readiness = createReadinessService({
            logger,
            timeoutMs: env.READINESS_CHECK_TIMEOUT_MS,
            checks: { redis: () => redis.ping(), queues: () => queues.ping() },
        });
        assert.deepEqual(await readiness.check(), { ready: true, checks: { redis: true, queues: true } });
    } finally {
        await queues.closeAll();
        await redis.close();
    }
});

test("readiness reports redis down when the URL points nowhere", { skip }, async () => {
    const badEnv = loadEnv({ source: testEnvSource({ DATABASE_URL: env.DATABASE_URL, REDIS_URL: "redis://127.0.0.1:1", STARTUP_DEPENDENCY_TIMEOUT_MS: "500" }), loadDotenv: false });
    const redis = createRedisConnection({ env: badEnv, logger, name: "bad" });
    try {
        await assert.rejects(redis.connect());
        const readiness = createReadinessService({ logger, timeoutMs: 300, checks: { redis: () => redis.ping() } });
        assert.deepEqual(await readiness.check(), { ready: false, checks: { redis: false } });
    } finally {
        await redis.close();
    }
});

test("email-api role boots on an ephemeral port, serves /health and /ready, shuts down in order", { skip }, async () => {
    const roleEnv = loadEnv({ source: testEnvSource({ DATABASE_URL: env.DATABASE_URL, REDIS_URL: env.REDIS_URL, PORT: "0", REDIS_KEY_PREFIX: "triostack:email:itest" }), loadDotenv: false });
    const exits = [];
    const shutdown = createShutdownController({ logger, timeoutMs: 10000, exit: (code) => exits.push(code) });
    const { server } = await getRole("email-api").start({ env: roleEnv, logger, shutdown });
    const url = `http://127.0.0.1:${server.address().port}`;
    try {
        const health = await (await fetch(`${url}/health`)).json();
        assert.equal(health.data.status, "healthy");
        const ready = await fetch(`${url}/ready`);
        assert.equal(ready.status, 200);
        // Phase 3 adds a cached "schema up to date" readiness check alongside
        // the Phase 1 trio.
        assert.deepEqual((await ready.json()).data.checks, { database: true, redis: true, queues: true, migrations: true });
    } finally {
        const result = await shutdown.shutdown("test");
        assert.equal(result.ok, true);
        assert.deepEqual(result.results.map((r) => r.name), ["http-server", "queues", "redis", "database"]);
        assert.deepEqual(exits, [0]);
    }
});

test("email-outbox and email-worker roles boot, stay idle, and shut down", { skip }, async () => {
    for (const roleName of ["email-outbox", "email-worker"]) {
        const roleEnv = loadEnv({ source: testEnvSource({ DATABASE_URL: env.DATABASE_URL, REDIS_URL: env.REDIS_URL, PROCESS_ROLE: roleName, REDIS_KEY_PREFIX: "triostack:email:itest", EMAIL_OUTBOX_POLL_INTERVAL_MS: "100" }), loadDotenv: false });
        const roleSink = createMemorySink();
        const roleLogger = createLogger({ sink: roleSink, level: "debug" });
        const exits = [];
        const shutdown = createShutdownController({ logger: roleLogger, timeoutMs: 10000, exit: (code) => exits.push(code) });
        const handle = await getRole(roleName).start({ env: roleEnv, logger: roleLogger, shutdown });
        await new Promise((r) => setTimeout(r, 350));
        if (roleName === "email-outbox") {
            // Phase 3: the loop now runs the real claim/publish tick; with
            // nothing PENDING in this scope it just finds no work each time.
            assert.ok(handle.loop.tickCount() >= 2);
            assert.ok(roleSink.text().includes("outbox.started"));
            assert.deepEqual(await handle.readiness.check(), { ready: true, checks: { database: true, redis: true, queues: true, migrations: true } });
        } else {
            // Phase 4: real BullMQ Workers for critical + transactional, now
            // wired with the real SMTP executor -- see worker.role.js.
            assert.equal(handle.workers.length, 2);
            assert.ok(roleSink.text().includes("worker.started"));
            assert.ok(roleSink.text().includes('"executionEnabled":true'));
            assert.deepEqual(await handle.readiness.check(), { ready: true, checks: { database: true, redis: true, queues: true } });
        }
        for (const queue of handle.queues.all()) {
            assert.equal((await queue.getJobCounts("waiting")).waiting, 0);
        }
        const result = await shutdown.shutdown("test");
        assert.equal(result.ok, true, roleName);
        assert.deepEqual(exits, [0]);
    }
});
