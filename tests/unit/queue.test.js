const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { loadEnv } = require("../../src/config/env");
const { QUEUE_NAMES, ALL_QUEUE_NAMES, PRIORITY_TO_QUEUE, buildJobId, buildQueueOptions, DEFAULT_JOB_OPTIONS } = require("../../src/config/queues");
const { buildRedisOptions, key } = require("../../src/config/redis");
const { createQueueRegistry } = require("../../src/queue/queueFactory");
const { buildWorkerOptions, createWorker } = require("../../src/queue/workerFactory");
const { createRedisConnection } = require("../../src/queue/connection");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { testEnvSource } = require("../support/env");

const env = loadEnv({ source: testEnvSource(), loadDotenv: false });
const logger = createLogger({ sink: createMemorySink() });

test("queue contracts are frozen to the approved names", () => {
    assert.deepEqual(ALL_QUEUE_NAMES, ["email-critical", "email-transactional", "email-bulk", "email-dlq"]);
    assert.equal(PRIORITY_TO_QUEUE.critical, QUEUE_NAMES.CRITICAL);
    assert.equal(PRIORITY_TO_QUEUE.transactional, QUEUE_NAMES.TRANSACTIONAL);
    assert.equal(PRIORITY_TO_QUEUE.bulk, QUEUE_NAMES.BULK);
    assert.equal(buildJobId.email(42n), "email-42");
    assert.equal(buildJobId.email("9223372036854775807"), "email-9223372036854775807");
    assert.equal(buildJobId.bulkChunk(7), "bulk-chunk-7");
    assert.equal(buildJobId.dlq(3), "dlq-3");
    assert.equal(DEFAULT_JOB_OPTIONS.attempts, 1);
});

test("redis options satisfy BullMQ requirements and never use ioredis keyPrefix", () => {
    const options = buildRedisOptions(env, { name: "api" });
    assert.equal(options.maxRetriesPerRequest, null);
    assert.equal(options.enableOfflineQueue, false);
    assert.equal(options.lazyConnect, true);
    assert.equal(options.keyPrefix, undefined);
    assert.equal(options.connectionName, "asynchronous-email-service:email-api:api");
    assert.equal(key(env, "lock", "outbox"), "triostack:email:test:lock:outbox");
});

test("queue and worker options carry the namespace prefix", () => {
    const fakeConnection = {};
    const q = buildQueueOptions(env, fakeConnection);
    assert.equal(q.prefix, "triostack:email:test");
    assert.equal(q.connection, fakeConnection);
    assert.equal(q.defaultJobOptions.attempts, 1);

    const w = buildWorkerOptions({ env, connection: fakeConnection, concurrency: 3, limiter: { max: 5, duration: 1000 } });
    assert.equal(w.prefix, "triostack:email:test");
    assert.equal(w.concurrency, 3);
    assert.equal(w.autorun, false);
    assert.deepEqual(w.limiter, { max: 5, duration: 1000 });
    assert.equal(buildWorkerOptions({ env, connection: fakeConnection }).concurrency, env.EMAIL_WORKER_CONCURRENCY);
});

// Fake BullMQ Queue: records construction, supports waitUntilReady/close.
class FakeQueue extends EventEmitter {
    constructor(name, options) {
        super();
        this.name = name;
        this.options = options;
        this.closed = false;
        FakeQueue.instances.push(this);
    }
    async waitUntilReady() {
        if (FakeQueue.failReady) throw new Error("redis down");
        return true;
    }
    async close() {
        this.closed = true;
    }
}
FakeQueue.instances = [];
FakeQueue.failReady = false;

test("queue registry creates the four queues lazily, pings, closes once, and exposes no enqueue helper", async () => {
    FakeQueue.instances = [];
    const connection = { client: { fake: true }, status: "ready" };
    const registry = createQueueRegistry({ env, logger, connection, QueueImpl: FakeQueue });
    assert.equal(registry.size(), 0);
    await registry.init();
    assert.equal(registry.size(), 4);
    assert.deepEqual(FakeQueue.instances.map((q) => q.name), ALL_QUEUE_NAMES);
    assert.equal(FakeQueue.instances[0].options.prefix, "triostack:email:test");
    assert.equal(registry.get("email-critical"), FakeQueue.instances[0]);
    assert.throws(() => registry.get("email-unknown"), /Unknown queue/);
    assert.equal(await registry.ping(), true);
    assert.equal(registry.add, undefined);
    assert.equal(registry.enqueue, undefined);

    connection.status = "reconnecting";
    await assert.rejects(registry.ping(), /not ready/);

    await registry.closeAll();
    await registry.closeAll();
    assert.ok(FakeQueue.instances.every((q) => q.closed));
    assert.throws(() => registry.get("email-bulk"), /closed/);
});

test("queue registry init fails when redis is unreachable", async () => {
    FakeQueue.failReady = true;
    try {
        const registry = createQueueRegistry({ env, logger, connection: { client: {}, status: "connecting" }, QueueImpl: FakeQueue });
        await assert.rejects(registry.init(), /redis down/);
    } finally {
        FakeQueue.failReady = false;
    }
});

test("worker factory validates inputs and does not autorun", () => {
    class FakeWorker extends EventEmitter {
        constructor(name, processor, options) {
            super();
            this.name = name;
            this.processor = processor;
            this.options = options;
        }
    }
    const connection = { client: {} };
    assert.throws(() => createWorker({ env, logger, connection, queueName: "nope", processor: async () => {}, WorkerImpl: FakeWorker }), /Unknown queue/);
    assert.throws(() => createWorker({ env, logger, connection, queueName: "email-bulk", processor: null, WorkerImpl: FakeWorker }), /processor/);
    const handle = createWorker({ env, logger, connection, queueName: "email-bulk", processor: async () => {}, concurrency: 2, WorkerImpl: FakeWorker });
    assert.equal(handle.worker.options.autorun, false);
    assert.equal(handle.worker.options.concurrency, 2);
});

test("redis connection wrapper: ping requires ready status, close falls back to disconnect", async () => {
    class FakeRedis extends EventEmitter {
        constructor(url, options) {
            super();
            this.url = url;
            this.options = options;
            this.status = "wait";
            this.disconnected = false;
        }
        async connect() {
            this.status = "ready";
            this.emit("ready");
        }
        async ping() {
            return "PONG";
        }
        async quit() {
            this.status = "end";
            return "OK";
        }
        disconnect() {
            this.disconnected = true;
        }
    }
    const conn = createRedisConnection({ env, logger, name: "t", RedisImpl: FakeRedis });
    await assert.rejects(conn.ping(), /not ready/);
    await conn.connect();
    assert.equal(conn.status, "ready");
    assert.equal(await conn.ping(), true);
    await conn.close();
    assert.equal(conn.client.status, "end");

    const conn2 = createRedisConnection({ env, logger, name: "t2", RedisImpl: FakeRedis });
    await conn2.close(); // never connected -> disconnect path
    assert.equal(conn2.client.disconnected, true);
    assert.equal(conn2.isClosed(), true);
});
