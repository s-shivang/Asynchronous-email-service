const { AppError } = require("../errors/AppError");

const formatIssues = (zodError) =>
    zodError.issues.flatMap((issue) => {
        const prefix = issue.path.join(".");
        if (issue.code === "unrecognized_keys") {
            return issue.keys.map((key) => ({ path: prefix ? `${prefix}.${key}` : key, message: "unrecognized field" }));
        }
        return [{ path: prefix || "(body)", message: issue.message }];
    });

/**
 * Validate req.body against a zod schema; the parsed (normalized) value
 * replaces req.body so handlers only ever see validated data.
 */
const validateBody = (schema) => (req, res, next) => {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return next(AppError.validation("Request body must be a JSON object"));
    }
    const result = schema.safeParse(body);
    if (!result.success) {
        return next(AppError.validation("Request validation failed", formatIssues(result.error)));
    }
    req.body = result.data;
    return next();
};

/** Some operations are only safe with a durable idempotency key. */
const requireIdempotencyKey = () => (req, res, next) => {
    if (!req.internalContext || !req.internalContext.idempotencyKey) {
        return next(AppError.validation("Idempotency-Key header is required", [{ header: "idempotency-key", message: "is required" }]));
    }
    return next();
};

/**
 * Validate req.query against a zod schema (Phase 6 list/filter endpoints);
 * the parsed (coerced/defaulted) value replaces req.query. Unknown query
 * keys are rejected the same way an unknown body field is -- an admin
 * filter typo should surface as 400, not be silently ignored.
 */
const validateQuery = (schema) => (req, res, next) => {
    const result = schema.safeParse(req.query || {});
    if (!result.success) {
        return next(AppError.validation("Query validation failed", formatIssues(result.error)));
    }
    req.query = result.data;
    return next();
};

module.exports = { validateBody, validateQuery, requireIdempotencyKey, formatIssues };
