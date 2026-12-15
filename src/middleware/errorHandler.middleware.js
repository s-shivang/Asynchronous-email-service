const { AppError, isAppError } = require("../errors/AppError");

// body-parser error types -> client-safe AppErrors
const translateBodyParserError = (error) => {
    if (error && error.type === "entity.parse.failed") {
        return AppError.validation("Malformed JSON body");
    }
    if (error && error.type === "entity.too.large") {
        return new AppError("PAYLOAD_TOO_LARGE");
    }
    if (error && error.type === "encoding.unsupported") {
        return AppError.validation("Unsupported content encoding");
    }
    if (error && error.type === "charset.unsupported") {
        return AppError.validation("Unsupported charset");
    }
    return null;
};

/**
 * Central error -> envelope translation. Clients only ever see
 * { success:false, error:{ code, message, details?, requestId } }. Stack
 * traces, SQL text, connection strings and secrets stay in the (redacted)
 * server log.
 */
const errorHandler = ({ logger }) => (error, req, res, next) => {
    const log = req.log || logger;
    let appError = isAppError(error) ? error : translateBodyParserError(error);

    if (!appError) {
        appError = AppError.internal(error);
        log.error("request.unhandled-error", { error, method: req.method, path: req.path });
    } else if (appError.status >= 500) {
        log.error("request.error", { code: appError.code, error: appError.cause || appError, method: req.method, path: req.path });
    } else {
        log.debug("request.rejected", { code: appError.code, status: appError.status, details: appError.details });
    }

    res.locals.errorCode = appError.code;

    if (res.headersSent) {
        return res.end();
    }
    if (appError.retryAfterSeconds != null) {
        res.setHeader("Retry-After", String(appError.retryAfterSeconds));
    }
    return res.status(appError.status).json(appError.toResponse(req.requestId));
};

module.exports = { errorHandler };
