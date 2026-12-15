// Attaches a request-scoped child logger (req.log) and emits one structured
// access-log line per request on completion. Tenant/org/user are added when
// the trusted-scope middleware has resolved them. Health probes are logged at
// debug level so they do not flood production logs.
const QUIET_PATHS = new Set(["/health", "/ready"]);

const requestContext = ({ logger }) => (req, res, next) => {
    const startedAt = process.hrtime.bigint();
    req.log = logger.child({ requestId: req.requestId });

    res.on("finish", () => {
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
        const scope = req.internalContext || {};
        const entry = {
            method: req.method,
            path: req.path,
            route: req.route?.path ? `${req.baseUrl || ""}${req.route.path}` : undefined,
            status: res.statusCode,
            durationMs: Math.round(durationMs * 100) / 100,
            caller: req.internalCaller || undefined,
            tenantId: scope.tenantId || undefined,
            organizationId: scope.organizationId || undefined,
            userId: scope.userId === undefined ? undefined : scope.userId,
            errorCode: res.locals.errorCode || undefined,
        };
        const level = res.statusCode >= 500 ? "error" : QUIET_PATHS.has(req.path) && res.statusCode < 400 ? "debug" : "info";
        req.log[level]("http.request", entry);
    });

    next();
};

module.exports = { requestContext };
