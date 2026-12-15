const { AppError } = require("../errors/AppError");

/**
 * Phase 13 hardening (review finding: "Notification Service token has too
 * much authority"): `createInternalAuth` + `trustedScope` only prove the
 * caller holds A valid internal token and named a real tenant/org -- they
 * never restricted WHICH internal caller may reach WHICH route. Every route
 * family was reachable by anyone holding either INTERNAL_SERVICE_TOKEN or
 * INTERNAL_SERVICE_TOKEN_NOTIFICATION, so a caller possessing only the
 * Notification Service token could, in principle, hit
 * /internal/providers, /internal/suppressions, /internal/dlq/:id/redrive,
 * etc. -- far more authority than Notification Service actually needs
 * (spec: "You need route-level capabilities, not just 'valid internal
 * token'").
 *
 * This is that capability check: a route- (or whole-router-) level
 * allowlist of `req.internalContext.caller` values, checked AFTER
 * `trustedScope` (which is what actually sets `.caller`). Deliberately a
 * flat allowlist per mount point, not a general permission/role system --
 * there are exactly two internal callers today (`bff`, `notification-service`),
 * and a third (e.g. a future identity/auth-service platform-send caller)
 * gets its own explicit entry when it's actually introduced, never an
 * accidental default grant.
 *
 * Uses the existing INVALID_INTERNAL_CONTEXT error code (403) -- this is
 * the same "your token is valid but your context/authority is wrong" family
 * trustedScope's own failures already use, not a new distinct concept.
 *
 * @param {...string} allowedCallers e.g. requireCaller("bff") or requireCaller("bff", "notification-service")
 */
const requireCaller = (...allowedCallers) => {
    const middleware = (req, res, next) => {
        const caller = req.internalContext ? req.internalContext.caller : null;
        if (!allowedCallers.includes(caller)) {
            return next(AppError.invalidInternalContext([{ header: "authorization", message: `caller "${caller || "unknown"}" is not authorized for this operation` }]));
        }
        return next();
    };
    // Tagged so tests/unit/internalRouteCapabilities.test.js can statically
    // verify, by walking the real Express router tree, that EVERY /internal/*
    // route actually has one of these in its handler chain -- a structural
    // guardrail, not just a documented convention, against a future route
    // being added without a capability check (it would otherwise default to
    // "any authenticated internal caller", not "no access").
    middleware.isRequireCallerCheck = true;
    middleware.allowedCallers = allowedCallers;
    return middleware;
};

module.exports = { requireCaller };
