// Phase 15 (Workstream 2, Platform/System Email). Builds req.internalContext
// for the PLATFORM-scoped endpoint ONLY -- the exact opposite job of
// trustedScope.middleware.js. Deliberately reads NOTHING from
// X-Tenant-Id/X-Organization-Id: even if a caller supplied them, they are
// silently ignored, never parsed, never trusted. Scope is PLATFORM by
// construction, never by a request-supplied choice (spec 2.2: "Never let
// the caller choose scope" -- there is no scope_type field anywhere on this
// route's request contract for exactly this reason).
//
// Idempotency-Key is still read the SAME way as the tenant-scoped route
// (single existing mechanism, never a second bespoke one) -- see
// requireIdempotencyKey() in validate.middleware.js, reused unchanged.
const { AppError } = require("../errors/AppError");
const { HEADERS, IDEMPOTENCY_KEY_RE } = (() => {
    const mod = require("../validators/internalHeaders");
    return { HEADERS: mod.HEADERS, IDEMPOTENCY_KEY_RE: /^[\x21-\x7E]{1,200}$/ };
})();

const platformScope = () => (req, res, next) => {
    const rawIdempotencyKey = req.headers[HEADERS.IDEMPOTENCY_KEY];
    const idempotencyKeyHeader = Array.isArray(rawIdempotencyKey) ? rawIdempotencyKey[0] : rawIdempotencyKey;
    let idempotencyKey = null;
    if (idempotencyKeyHeader !== undefined && idempotencyKeyHeader !== null && String(idempotencyKeyHeader).trim() !== "") {
        const text = String(idempotencyKeyHeader).trim();
        if (!IDEMPOTENCY_KEY_RE.test(text)) {
            return next(AppError.invalidInternalContext([{ header: HEADERS.IDEMPOTENCY_KEY, message: "must be 1-200 printable ASCII characters without spaces" }]));
        }
        idempotencyKey = text;
    }

    req.internalContext = Object.freeze({
        scopeType: "PLATFORM",
        tenantId: null,
        organizationId: null,
        userId: null,
        softwareId: null,
        actorType: "SERVICE",
        authType: null,
        permissionMode: null,
        permissionCodes: [],
        idempotencyKey,
        caller: req.internalCaller || null,
        requestId: req.requestId || null,
    });

    if (req.log) {
        req.log = req.log.child({ caller: req.internalContext.caller, scopeType: "PLATFORM" });
    }

    return next();
};

module.exports = { platformScope };
