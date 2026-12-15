const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createShutdownController } = require("../../src/utils/gracefulShutdown");
const { createPollingLoop } = require("../../src/utils/pollingLoop");
const { createLogger, createMemorySink } = require("../../src/logging/logger");

const makeLogger = () => {
    const sink = createMemorySink();
    return { logger: createLogger({ sink, level: "debug" }), sink };
};

test("closers run in registration order and the process exits 0", async () => {
    const { logger } = makeLogger();
    const order = [];
    const exits = [];
    const shutdown = createShutdownController({ logger, timeoutMs: 1000, exit: (code) => exits.push(code) });
    shutdown.register("http-server", async () => order.push("http-server"));
    shutdown.register("queues", async () => {
        await new Promise((r) => setTimeout(r, 20));
        order.push("queues");
    });
    shutdown.register("redis", async () => order.push("redis"));
    shutdown.register("database", async () => order.push("database"));
    shutdown.register("logger", async () => order.push("logger"));

    const result = await shutdown.shutdown("SIGTERM");
    assert.deepEqual(order, ["http-server", "queues", "redis", "database", "logger"]);
    assert.equal(result.ok, true);
    assert.deepEqual(exits, [0]);
});

test("a repeated signal does not execute teardown twice", async () => {
    const { logger, sink } = makeLogger();
    let calls = 0;
    const exits = [];
    const shutdown = createShutdownController({ logger, timeoutMs: 1000, exit: (code) => exits.push(code) });
    shutdown.register("slow", () => new Promise((r) => setTimeout(() => { calls += 1; r(); }, 30)));

    const proc = new EventEmitter();
    shutdown.bindSignals(proc);
    proc.emit("SIGINT");
    proc.emit("SIGINT");
    proc.emit("SIGTERM");
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(calls, 1);
    assert.equal(exits.length, 1);
    assert.ok(sink.text().includes("shutdown.duplicate-signal"));
});

test("a failing closer does not stop the sequence; exit code becomes 1", async () => {
    const { logger } = makeLogger();
    const order = [];
    const exits = [];
    const shutdown = createShutdownController({ logger, timeoutMs: 1000, exit: (code) => exits.push(code) });
    shutdown.register("a", async () => order.push("a"));
    shutdown.register("b", async () => {
        throw new Error("b failed");
    });
    shutdown.register("c", async () => order.push("c"));
    const result = await shutdown.shutdown("test");
    assert.deepEqual(order, ["a", "c"]);
    assert.equal(result.ok, false);
    assert.deepEqual(exits, [1]);
});

test("a hanging closer is bounded by the timeout", async () => {
    const { logger, sink } = makeLogger();
    const exits = [];
    const shutdown = createShutdownController({ logger, timeoutMs: 50, exit: (code) => exits.push(code) });
    shutdown.register("hang", () => new Promise(() => {}));
    const result = await shutdown.shutdown("test");
    assert.equal(result.timedOut, true);
    assert.deepEqual(exits, [1]);
    assert.ok(sink.text().includes("shutdown.timeout"));
});

test("polling loop never overlaps ticks and stops cleanly", async () => {
    const { logger } = makeLogger();
    let active = 0;
    let maxActive = 0;
    const loop = createPollingLoop({
        name: "t",
        intervalMs: 5,
        logger,
        onTick: async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 10));
            active -= 1;
            return { claimed: 0 };
        },
    });
    loop.start();
    await new Promise((r) => setTimeout(r, 60));
    await loop.stop();
    assert.equal(maxActive, 1);
    assert.ok(loop.tickCount() >= 2);
    assert.equal(loop.isRunning(), false);
    const ticksAtStop = loop.tickCount();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(loop.tickCount(), ticksAtStop);
});
