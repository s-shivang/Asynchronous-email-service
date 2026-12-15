const test = require("node:test");
const assert = require("node:assert/strict");
const { parseTrustedHeaders, parseBigIntId, isValidRequestId } = require("../../src/validators/internalHeaders");
const { buildTestApp, startServer } = require("../support/app");
const { VALID_TOKEN } = require("../support/env");

const HUGE_ID = "9223372036854775807"; // BIGINT max, above Number.MAX_SAFE_INTEGER
const AUTH = { Authorization: `Bearer ${VALID_TOKEN}` };

test("parseBigIntId keeps BIGINT ids as strings and rejects unsafe values", () => {
    assert.deepEqual(parseBigIntId("1001"), { ok: true, value: "1001" });
    assert.deepEqual(parseBigIntId(HUGE_ID), { ok: true, value: HUGE_ID });
    assert.equal(parseBigIntId("9223372036854775808").ok, false); // BIGINT max + 1
    for (const bad of ["0", "-1", "1.5", "abc", "", " ", "1e5", "01", "12345678901234567890"]) {
        assert.equal(parseBigIntId(bad).ok, false, `id=${bad}`);
    }
    assert.equal(parseBigIntId(undefined).ok, false);
});

test("tenant and organization ids are required and parsed safely", () => {
    const ok = parseTrustedHeaders({ "x-tenant-id": HUGE_ID, "x-organization-id": " 2001 " });
    assert.equal(ok.errors.length, 0);
    assert.equal(ok.context.tenantId, HUGE_ID);
    assert.equal(typeof ok.context.tenantId, "string");
    assert.equal(ok.context.organizationId, "2001");

    const missing = parseTrustedHeaders({});
    assert.equal(missing.context, null);
    assert.deepEqual(
        missing.errors.map((e) => e.header).sort(),
        ["x-organization-id", "x-tenant-id"]
    );

    const invalid = parseTrustedHeaders({ "x-tenant-id": "abc", "x-organization-id": "2001" });
    assert.equal(invalid.errors[0].header, "x-tenant-id");
});

test("user id is optional: absent -> null, blank -> null, invalid -> error, valid -> string", () => {
    const base = { "x-tenant-id": "1", "x-organization-id": "2" };
    assert.equal(parseTrustedHeaders(base).context.userId, null);
    assert.equal(parseTrustedHeaders({ ...base, "x-user-id": "" }).context.userId, null);
    assert.equal(parseTrustedHeaders({ ...base, "x-user-id": HUGE_ID }).context.userId, HUGE_ID);
    const bad = parseTrustedHeaders({ ...base, "x-user-id": "not-an-id" });
    assert.equal(bad.context, null);
    assert.equal(bad.errors[0].header, "x-user-id");
});

test("actor type defaults from user presence and can be overridden", () => {
    const base = { "x-tenant-id": "1", "x-organization-id": "2" };
    assert.equal(parseTrustedHeaders(base).context.actorType, "SERVICE");
    assert.equal(parseTrustedHeaders({ ...base, "x-user-id": "5" }).context.actorType, "USER");
    assert.equal(parseTrustedHeaders({ ...base, "x-actor-type": "scheduled_job" }).context.actorType, "SCHEDULED_JOB");
    assert.equal(parseTrustedHeaders({ ...base, "x-actor-type": "ROBOT" }).context, null);
});

test("software id, permission headers, idempotency key follow the contract", () => {
    const base = { "x-tenant-id": "1", "x-organization-id": "2" };
    const full = parseTrustedHeaders({
        ...base,
        "x-software-id": "77",
        "x-permission-mode": "USER",
        "x-permission-codes": "email_templates.view, email_templates.edit,email_templates.view",
        "idempotency-key": "notification-delivery:123",
        "x-auth-type": "tenant",
    });
    assert.equal(full.errors.length, 0);
    assert.equal(full.context.softwareId, "77");
    assert.equal(full.context.permissionMode, "user");
    assert.deepEqual(full.context.permissionCodes, ["email_templates.view", "email_templates.edit"]);
    assert.equal(full.context.idempotencyKey, "notification-delivery:123");
    assert.equal(full.context.authType, "tenant");

    assert.equal(parseTrustedHeaders(base).context.softwareId, null);
    assert.equal(parseTrustedHeaders({ ...base, "x-software-id": "x" }).context, null);
    assert.equal(parseTrustedHeaders({ ...base, "x-permission-mode": "admin" }).context, null);
    assert.equal(parseTrustedHeaders({ ...base, "x-permission-codes": "ok.code, bad code" }).context, null);
    assert.equal(parseTrustedHeaders({ ...base, "idempotency-key": "has space" }).context, null);
    assert.equal(parseTrustedHeaders({ ...base, "idempotency-key": "x".repeat(201) }).context, null);
});

test("requireScope=false makes tenant/org optional but still validated when present", () => {
    assert.equal(parseTrustedHeaders({}, { requireScope: false }).errors.length, 0);
    assert.equal(parseTrustedHeaders({ "x-tenant-id": "bad" }, { requireScope: false }).context, null);
});

test("request id validation", () => {
    assert.equal(isValidRequestId("req-1_2.3:4"), true);
    assert.equal(isValidRequestId("x".repeat(129)), false);
    assert.equal(isValidRequestId("has space"), false);
    assert.equal(isValidRequestId(""), false);
});

test("HTTP: trusted scope middleware builds req.internalContext end to end", async () => {
    const ctx = buildTestApp();
    const server = await startServer(ctx.app);
    try {
        const res = await fetch(`${server.url}/internal/context`, {
            headers: { ...AUTH, "X-Tenant-Id": HUGE_ID, "X-Organization-Id": "2001", "X-Software-Id": "3" },
        });
        assert.equal(res.status, 200);
        const { data } = await res.json();
        assert.equal(data.tenantId, HUGE_ID);
        assert.equal(data.organizationId, "2001");
        assert.equal(data.userId, null);
        assert.equal(data.softwareId, "3");
        assert.equal(data.actorType, "SERVICE");
        assert.equal(data.caller, "bff");
        assert.ok(data.requestId);

        const bad = await fetch(`${server.url}/internal/context`, {
            headers: { ...AUTH, "X-Tenant-Id": "1", "X-Organization-Id": "2", "X-User-Id": "nope" },
        });
        assert.equal(bad.status, 403);
        const body = await bad.json();
        assert.equal(body.error.code, "INVALID_INTERNAL_CONTEXT");
        assert.equal(body.error.details[0].header, "x-user-id");

        // Scope must never be read from body/query.
        const spoof = await fetch(`${server.url}/internal/context?tenantId=1&organizationId=2`, { headers: AUTH });
        assert.equal(spoof.status, 403);
    } finally {
        await server.close();
    }
});
