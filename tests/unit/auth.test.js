const test = require("node:test");
const assert = require("node:assert/strict");
const { buildTestApp, startServer } = require("../support/app");
const { VALID_TOKEN, NOTIFICATION_TOKEN } = require("../support/env");
const { constantTimeCompare } = require("../../src/utils/constantTimeCompare");

const SCOPE = { "X-Tenant-Id": "1001", "X-Organization-Id": "2001" };

let ctx;
let server;
test.before(async () => {
    ctx = buildTestApp({ envOverrides: { INTERNAL_SERVICE_TOKEN_NOTIFICATION: NOTIFICATION_TOKEN } });
    server = await startServer(ctx.app);
});
test.after(async () => server.close());
test.beforeEach(() => {
    ctx.sink.lines.length = 0;
});

const get = (path, headers = {}) => fetch(`${server.url}${path}`, { headers });

test("no Authorization -> 401 UNAUTHENTICATED with envelope, no scope evaluation", async () => {
    const res = await get("/internal/context"); // deliberately no scope headers either
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.error.code, "UNAUTHENTICATED");
    assert.ok(body.error.requestId);
    assert.equal(body.error.details, undefined); // scope errors were never computed
});

test("malformed Authorization headers -> 401", async () => {
    for (const value of ["Basic abc", "Bearer", "Bearer a b", VALID_TOKEN, `Token ${VALID_TOKEN}`]) {
        const res = await get("/internal/context", { Authorization: value, ...SCOPE });
        assert.equal(res.status, 401, `Authorization: ${value}`);
        assert.equal((await res.json()).error.code, "UNAUTHENTICATED");
    }
});

test("wrong token -> 401 with the same generic message as missing token", async () => {
    const missing = await (await get("/internal/context", SCOPE)).json();
    const wrong = await (await get("/internal/context", { Authorization: `Bearer ${VALID_TOKEN}x`, ...SCOPE })).json();
    assert.equal(wrong.error.code, "UNAUTHENTICATED");
    assert.equal(wrong.error.message, missing.error.message);
});

test("correct BFF token accepted and caller recorded; auth runs before scope", async () => {
    const res = await get("/internal/context", { Authorization: `Bearer ${VALID_TOKEN}`, ...SCOPE });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.data.caller, "bff");

    // Valid token but missing scope -> scope error (proves order: auth passed first)
    const noScope = await get("/internal/context", { Authorization: `Bearer ${VALID_TOKEN}` });
    assert.equal(noScope.status, 403);
    assert.equal((await noScope.json()).error.code, "INVALID_INTERNAL_CONTEXT");
});

test("notification-service token is a distinct caller identity", async () => {
    const res = await get("/internal/context", { Authorization: `bearer ${NOTIFICATION_TOKEN}`, ...SCOPE });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).data.caller, "notification-service");
});

test("token is never leaked in responses or logs", async () => {
    const res = await get("/internal/context", { Authorization: `Bearer ${VALID_TOKEN}`, ...SCOPE });
    const text = await res.text();
    assert.ok(!text.includes(VALID_TOKEN));
    await get("/internal/context", { Authorization: `Bearer ${VALID_TOKEN}x`, ...SCOPE });
    const logs = ctx.sink.text();
    assert.ok(!logs.includes(VALID_TOKEN));
    assert.ok(!logs.includes(NOTIFICATION_TOKEN));
});

test("token is not accepted from query string or body", async () => {
    const q = await get(`/internal/context?token=${VALID_TOKEN}&access_token=${VALID_TOKEN}`, SCOPE);
    assert.equal(q.status, 401);
    const b = await fetch(`${server.url}/internal/context`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...SCOPE },
        body: JSON.stringify({ token: VALID_TOKEN }),
    });
    assert.equal(b.status, 401);
});

test("constantTimeCompare handles types and lengths safely", () => {
    assert.equal(constantTimeCompare("abc", "abc"), true);
    assert.equal(constantTimeCompare("abc", "abd"), false);
    assert.equal(constantTimeCompare("abc", "abcd"), false);
    assert.equal(constantTimeCompare("", ""), false);
    assert.equal(constantTimeCompare(undefined, "abc"), false);
    assert.equal(constantTimeCompare("abc", undefined), false);
    assert.equal(constantTimeCompare(123, "123"), false);
});
