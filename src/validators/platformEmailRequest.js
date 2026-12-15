// Request contract for POST /internal/platform/emails (Phase 15, Workstream
// 2: Platform/System Email). Deliberately a NARROW, governed contract --
// TEMPLATE-only (spec 2.3: "Avoid arbitrary RAW system sends from
// authentication services"), a single recipient, no scope_type field
// anywhere (spec 2.2: "Never let the caller choose scope" -- scope is fixed
// PLATFORM by platformScope.middleware.js, never by request content), no
// provider_config_id/sender_identity_id override, no priority override
// (every platform system message is 'critical' -- see
// platformEmailAcceptance.service.js).
//
// template_code is restricted to an explicit allowlist
// (EMAIL_PLATFORM_TEMPLATE_CODES) -- identity-service supplies VARIABLES
// only; Email Service still owns template/rendering/provider/sender/delivery
// (spec 2.3). Template codes use the SAME underscore convention every other
// template_code in this service uses (email_templates.template_code's own
// CHECK constraint, migration 006) -- "auth.password_reset" in the spec's
// illustrative example becomes "auth_password_reset" here, never a literal
// dotted code the frozen template schema cannot store.
const { z } = require("zod");
const { parseEmailAddress } = require("../utils/emailAddress");

const TEMPLATE_CODE_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const FORBIDDEN_DATA_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_DATA_DEPTH = 16;

const emailField = z.string().transform((value, ctx) => {
    const parsed = parseEmailAddress(value);
    if (!parsed.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `email address ${parsed.reason}` });
        return z.NEVER;
    }
    return parsed;
});

const inspectPlainData = (value, path, ctx, depth = 0) => {
    if (depth > MAX_DATA_DEPTH) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: `nesting deeper than ${MAX_DATA_DEPTH} levels` });
        return;
    }
    if (Array.isArray(value)) {
        value.forEach((item, index) => inspectPlainData(item, [...path, index], ctx, depth + 1));
        return;
    }
    if (value && typeof value === "object") {
        if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: "must be a plain JSON object" });
            return;
        }
        for (const key of Object.keys(value)) {
            if (FORBIDDEN_DATA_KEYS.has(key)) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path, key], message: "forbidden key" });
                continue;
            }
            inspectPlainData(value[key], [...path, key], ctx, depth + 1);
        }
        return;
    }
    if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: "must be JSON-compatible" });
    }
};

const variablesField = (maxBytes) =>
    z
        .unknown()
        .superRefine((value, ctx) => {
            if (value === null || typeof value !== "object" || Array.isArray(value)) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, message: "variables must be a JSON object" });
                return;
            }
            inspectPlainData(value, [], ctx);
            const size = Buffer.byteLength(JSON.stringify(value), "utf8");
            if (size > maxBytes) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, message: `variables exceeds ${maxBytes} bytes (${size})` });
            }
        })
        .optional();

/**
 * @param {{ EMAIL_PLATFORM_TEMPLATE_CODES: string, EMAIL_MAX_TEMPLATE_DATA_BYTES: number }} env
 */
const buildPlatformSendEmailSchema = (env) => {
    const allowedTemplateCodes = new Set(
        env.EMAIL_PLATFORM_TEMPLATE_CODES.split(",")
            .map((s) => s.trim())
            .filter(Boolean)
    );

    return z
        .object({
            template_code: z
                .string()
                .trim()
                .max(100)
                .regex(TEMPLATE_CODE_RE, "must look like auth_password_reset")
                .refine((code) => allowedTemplateCodes.has(code), (code) => ({ message: `template_code "${code}" is not an approved platform system template` })),
            recipient: z
                .object({
                    email: emailField,
                    name: z.string().trim().max(200).optional(),
                })
                .strict(),
            variables: variablesField(env.EMAIL_MAX_TEMPLATE_DATA_BYTES),
        })
        .strict();
};

module.exports = { buildPlatformSendEmailSchema, TEMPLATE_CODE_RE };
