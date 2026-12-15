// Public webhook ingress HTTP shape only (spec §4-10): raw-body capture
// (already done by the raw() body parser mounted ahead of this route, see
// webhookIngestion.routes.js), path-param validation, content-type check,
// and handing everything else to webhookIngestion.service.js. No business
// logic, no tenant/org headers are read or trusted here -- this route sits
// entirely outside the /internal auth chain (spec §5/§42).
const { AppError } = require("../errors/AppError");
const { parseBigIntId } = require("../validators/internalHeaders");

const PROVIDER_CODE_RE = /^[a-z0-9_-]{1,64}$/;
// Kept intentionally small: providers send JSON or form-encoded webhook
// bodies, never anything richer. Anything else is rejected before the
// (fixed-cost) verification step ever runs (spec §51 content-type validation).
const ALLOWED_CONTENT_TYPES = ["application/json", "application/x-www-form-urlencoded"];

const createWebhookIngestionController = ({ webhookIngestionService }) => {
    const receive = async (req, res) => {
        const providerCodeFromUrl = String(req.params.providerCode || "").toLowerCase();
        if (!PROVIDER_CODE_RE.test(providerCodeFromUrl)) throw AppError.notFound("Not found");

        const idParsed = parseBigIntId(req.params.providerConfigId);
        if (!idParsed.ok) throw AppError.notFound("Not found");

        const contentType = String(req.headers["content-type"] || "")
            .split(";")[0]
            .trim()
            .toLowerCase();
        if (!ALLOWED_CONTENT_TYPES.includes(contentType)) {
            throw AppError.validation("Unsupported content type");
        }

        // req.body is a Buffer here -- see the express.raw() mount in
        // webhookIngestion.routes.js, deliberately placed BEFORE app.js's
        // global express.json() so this route never has its body
        // parsed/mutated ahead of signature verification.
        const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === "string" ? req.body : "", "utf8");

        const result = await webhookIngestionService.ingest({
            providerCodeFromUrl,
            providerConfigId: idParsed.value,
            rawBody,
            headers: req.headers,
        });
        return res.status(result.status).json(result.body);
    };

    return { receive };
};

module.exports = { createWebhookIngestionController };
