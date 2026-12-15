const { AppError } = require("../errors/AppError");
const { constantTimeCompare } = require("../utils/constantTimeCompare");

const BEARER_RE = /^Bearer\s+(\S+)$/i;

/**
 * Static internal service authentication -- the ONLY authentication this
 * service performs (session/JWT validation is the BFF's job). Runs before any
 * tenant-scope evaluation. Constant-time comparison prevents timing leaks;
 * failures share one generic 401.
 *
 * @param {{ env: { INTERNAL_SERVICE_TOKEN: string } }} deps
 */
const createInternalAuth = ({ env }) => {
    const callers = [{ caller: "bff", token: env.INTERNAL_SERVICE_TOKEN }];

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
