const { AppError } = require("../errors/AppError");
const { constantTimeCompare } = require("../utils/constantTimeCompare");

const BEARER_RE = /^Bearer\s+(\S+)$/i;

/**
 * Static internal service authentication -- the ONLY authentication this
 * service performs (session/JWT validation is the BFF's job). Runs before any
 * tenant-scope evaluation. Every configured token is compared on every
 * request (constant-time, fixed work) so timing reveals neither which caller
 * identity exists nor how long the expected token is. Failures share one
 * generic 401.
 *
 * @param {{ env: { INTERNAL_SERVICE_TOKEN: string, INTERNAL_SERVICE_TOKEN_NOTIFICATION?: string, INTERNAL_SERVICE_TOKEN_IDENTITY?: string } }} deps
 */
const createInternalAuth = ({ env }) => {
    const callers = [{ caller: "bff", token: env.INTERNAL_SERVICE_TOKEN }];
    if (env.INTERNAL_SERVICE_TOKEN_NOTIFICATION) {
        callers.push({ caller: "notification-service", token: env.INTERNAL_SERVICE_TOKEN_NOTIFICATION });
    }
    // Phase 15 (Workstream 2, Platform/System Email): a dedicated caller
    // identity for the platform/system-send endpoint ONLY -- see
    // requireCaller.middleware.js and internalPlatformEmail.routes.js.
    // Holding this token proves nothing beyond "this request came from
    // identity-service"; it grants NO route access by itself (every /internal/*
    // route still requires its own explicit requireCaller() grant).
    if (env.INTERNAL_SERVICE_TOKEN_IDENTITY) {
        callers.push({ caller: "identity-service", token: env.INTERNAL_SERVICE_TOKEN_IDENTITY });
    }

    return (req, res, next) => {
        const header = req.headers.authorization;
        const match = typeof header === "string" ? BEARER_RE.exec(header.trim()) : null;
        const provided = match ? match[1] : "";

        let matched = null;
        for (const entry of callers) {
            const equal = constantTimeCompare(provided, entry.token);
            if (equal && matched === null) matched = entry.caller;
        }

        if (!match || matched === null) {
            return next(AppError.unauthenticated());
        }

        req.internalCaller = matched;
        return next();
    };
};

module.exports = { createInternalAuth };
