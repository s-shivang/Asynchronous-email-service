const { AppError } = require("../errors/AppError");
const { version } = require("../../package.json");

/**
 * @param {{ env: object, readiness: { check: () => Promise<{ready: boolean, checks: object}> } }} deps
 */
const createHealthController = ({ env, readiness }) => {
    // Liveness: the process is up. Never touches a dependency.
    const getHealth = (req, res) => {
        res.status(200).json({
            success: true,
            data: {
                service: env.SERVICE_NAME,
                status: "healthy",
                processRole: env.PROCESS_ROLE,
                version,
                uptimeSeconds: Math.round(process.uptime()),
            },
        });
    };

    // Readiness: dependencies needed to serve safely are reachable.
    const getReady = async (req, res, next) => {
        try {
            const { ready, checks } = await readiness.check();
            if (!ready) {
                res.locals.errorCode = "SERVICE_NOT_READY";
                const body = AppError.notReady().toResponse(req.requestId);
                body.error.checks = checks;
                return res.status(503).json(body);
            }
            return res.status(200).json({ success: true, data: { ready: true, checks } });
        } catch (error) {
            return next(error);
        }
    };

    return { getHealth, getReady };
};

module.exports = { createHealthController };
