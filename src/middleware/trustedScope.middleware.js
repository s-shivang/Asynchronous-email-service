const { AppError } = require("../errors/AppError");
const { parseTrustedHeaders } = require("../validators/internalHeaders");

/**
 * Builds req.internalContext from the trusted headers the BFF (or another
 * approved internal caller) injects. Must run AFTER createInternalAuth: the
 * headers are only trustworthy once the caller has proven the static token.
 *
 * requireScope=true (default) makes X-Tenant-Id and X-Organization-Id
 * mandatory -- every tenant-owned route uses that. X-User-Id stays optional
 * everywhere: absent -> userId = null (automated callers), never an error.
 *
 * @param {{ requireScope?: boolean }} [options]
 */
const trustedScope = ({ requireScope = true } = {}) => (req, res, next) => {
    const { context, errors } = parseTrustedHeaders(req.headers, { requireScope });
    if (errors.length) {
        return next(AppError.invalidInternalContext(errors));
    }

    req.internalContext = Object.freeze({
        ...context,
        caller: req.internalCaller || null,
        requestId: req.requestId || null,
    });

    if (req.log) {
        req.log = req.log.child({
            caller: req.internalContext.caller,
            tenantId: context.tenantId,
            organizationId: context.organizationId,
            userId: context.userId,
        });
    }

    return next();
};

module.exports = { trustedScope };
