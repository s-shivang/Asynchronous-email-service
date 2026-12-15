// Parsing/validation of the trusted internal header contract
// (docs/architecture.md §2). Platform ids are BIGINT on the wire and in the
// database; they are kept as decimal strings end-to-end so no id is ever
// rounded by JavaScript's Number.
const BIGINT_RE = /^[1-9][0-9]{0,18}$/;
const BIGINT_MAX = 9223372036854775807n;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7E]{1,200}$/; // printable ASCII, no spaces
const PERMISSION_CODE_RE = /^[A-Za-z0-9_.*-]{1,100}$/;
const PERMISSION_MODES = Object.freeze(["tenant", "user", "super_admin"]);
const ACTOR_TYPES = Object.freeze(["USER", "SERVICE", "SYSTEM", "SCHEDULED_JOB", "WEBHOOK"]);
const AUTH_TYPES = Object.freeze(["user", "tenant"]);

const HEADERS = Object.freeze({
    TENANT_ID: "x-tenant-id",
    ORGANIZATION_ID: "x-organization-id",
    USER_ID: "x-user-id",
    SOFTWARE_ID: "x-software-id",
    REQUEST_ID: "x-request-id",
    IDEMPOTENCY_KEY: "idempotency-key",
    PERMISSION_MODE: "x-permission-mode",
    PERMISSION_CODES: "x-permission-codes",
    ACTOR_TYPE: "x-actor-type",
    AUTH_TYPE: "x-auth-type",
});

/**
 * @param {unknown} value
 * @returns {{ ok: true, value: string } | { ok: false, reason: string }}
 */
const parseBigIntId = (value) => {
    if (value === undefined || value === null) return { ok: false, reason: "is required" };
    const text = String(value).trim();
    if (!BIGINT_RE.test(text)) return { ok: false, reason: "must be a positive integer id" };
    if (BigInt(text) > BIGINT_MAX) return { ok: false, reason: "exceeds the BIGINT range" };
    return { ok: true, value: text };
};

const isPresent = (value) => value !== undefined && value !== null && String(value).trim() !== "";

const single = (headers, name) => {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value;
};

/**
 * Parse the trusted headers into a normalized context.
 * @param {Record<string, string|string[]|undefined>} headers lower-cased header map (Node/Express)
 * @param {{ requireScope?: boolean }} [options]
 * @returns {{ context: object|null, errors: Array<{ header: string, message: string }> }}
 */
const parseTrustedHeaders = (headers, { requireScope = true } = {}) => {
    const errors = [];
    const fail = (header, message) => errors.push({ header, message });

    const context = {
        tenantId: null,
        organizationId: null,
        userId: null,
        softwareId: null,
        actorType: null,
        authType: null,
        permissionMode: null,
        permissionCodes: [],
        idempotencyKey: null,
    };

    for (const [field, header] of [
        ["tenantId", HEADERS.TENANT_ID],
        ["organizationId", HEADERS.ORGANIZATION_ID],
    ]) {
        const raw = single(headers, header);
        if (!isPresent(raw)) {
            if (requireScope) fail(header, "is required");
            continue;
        }
        const parsed = parseBigIntId(raw);
        if (!parsed.ok) fail(header, parsed.reason);
        else context[field] = parsed.value;
    }

    for (const [field, header] of [
        ["userId", HEADERS.USER_ID],
        ["softwareId", HEADERS.SOFTWARE_ID],
    ]) {
        const raw = single(headers, header);
        if (!isPresent(raw)) continue; // optional: absent -> null, never an error
        const parsed = parseBigIntId(raw);
        if (!parsed.ok) fail(header, parsed.reason);
        else context[field] = parsed.value;
    }

    const actorType = single(headers, HEADERS.ACTOR_TYPE);
    if (isPresent(actorType)) {
        const normalized = String(actorType).trim().toUpperCase();
        if (!ACTOR_TYPES.includes(normalized)) fail(HEADERS.ACTOR_TYPE, `must be one of ${ACTOR_TYPES.join(", ")}`);
        else context.actorType = normalized;
    }
    if (!context.actorType) context.actorType = context.userId ? "USER" : "SERVICE";

    const authType = single(headers, HEADERS.AUTH_TYPE);
    if (isPresent(authType)) {
        const normalized = String(authType).trim().toLowerCase();
        if (!AUTH_TYPES.includes(normalized)) fail(HEADERS.AUTH_TYPE, `must be one of ${AUTH_TYPES.join(", ")}`);
        else context.authType = normalized;
    }

    const permissionMode = single(headers, HEADERS.PERMISSION_MODE);
    if (isPresent(permissionMode)) {
        const normalized = String(permissionMode).trim().toLowerCase();
        if (!PERMISSION_MODES.includes(normalized)) fail(HEADERS.PERMISSION_MODE, `must be one of ${PERMISSION_MODES.join(", ")}`);
        else context.permissionMode = normalized;
    }

    const permissionCodes = single(headers, HEADERS.PERMISSION_CODES);
    if (isPresent(permissionCodes)) {
        const codes = String(permissionCodes)
            .split(",")
            .map((code) => code.trim())
            .filter(Boolean);
        if (codes.length > 500) fail(HEADERS.PERMISSION_CODES, "contains too many codes");
        else if (codes.some((code) => !PERMISSION_CODE_RE.test(code))) fail(HEADERS.PERMISSION_CODES, "contains an invalid permission code");
        else context.permissionCodes = Array.from(new Set(codes));
    }

    const idempotencyKey = single(headers, HEADERS.IDEMPOTENCY_KEY);
    if (isPresent(idempotencyKey)) {
        const text = String(idempotencyKey).trim();
        if (!IDEMPOTENCY_KEY_RE.test(text)) fail(HEADERS.IDEMPOTENCY_KEY, "must be 1-200 printable ASCII characters without spaces");
        else context.idempotencyKey = text;
    }

    return { context: errors.length ? null : context, errors };
};

const isValidRequestId = (value) => typeof value === "string" && REQUEST_ID_RE.test(value);

module.exports = {
    HEADERS,
    parseBigIntId,
    parseTrustedHeaders,
    isValidRequestId,
    PERMISSION_MODES,
    ACTOR_TYPES,
    AUTH_TYPES,
};
