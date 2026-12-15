// Request contracts for /internal/bulk-jobs (Workstream 5). Bulk is
// TEMPLATE-mode only in V1 -- RAW bulk content raises the same "who may
// send unvalidated HTML" question EMAIL_RAW_SEND_CALLERS already answers
// for single-send, at 1000x the blast radius; deferred until a real need
// exists. Scope (tenant/org/user) is NEVER read from the body, same rule as
// every other /internal contract.
const { z } = require("zod");
const { parseEmailAddress } = require("../utils/emailAddress");
const { parseBigIntId } = require("./internalHeaders");

const TEMPLATE_CODE_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const FORBIDDEN_DATA_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_DATA_DEPTH = 16;

const bigIntString = z.union([z.string(), z.number().int().positive()]).transform((value, ctx) => {
    const parsed = parseBigIntId(value);
    if (!parsed.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `must be a positive integer id (${parsed.reason})` });
        return z.NEVER;
    }
    return parsed.value;
});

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
    }
};

const jsonObject = (maxBytes, label) =>
    z
        .unknown()
        .optional()
        .superRefine((value, ctx) => {
            if (value === undefined) return;
            if (value === null || typeof value !== "object" || Array.isArray(value)) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label} must be a JSON object` });
                return;
            }
            inspectPlainData(value, [], ctx);
            const size = Buffer.byteLength(JSON.stringify(value), "utf8");
            if (size > maxBytes) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label} exceeds ${maxBytes} bytes (${size})` });
        });

const createBulkJobSchema = z
    .object({
        display_name: z.string().trim().min(1).max(200),
        template_code: z.string().trim().max(100).regex(TEMPLATE_CODE_RE, "must look like payment_received"),
        sender_identity_id: bigIntString.optional(),
        provider_config_id: bigIntString.optional(),
    })
    .strict();

/**
 * @param {{ EMAIL_MAX_TEMPLATE_DATA_BYTES: number, EMAIL_BULK_MAX_RECIPIENTS_PER_REQUEST: number }} env
 */
const buildAddRecipientsSchema = (env) =>
    z
        .object({
            recipients: z
                .array(
                    z
                        .object({
                            email: emailField,
                            name: z.string().trim().max(200).optional(),
                            data: jsonObject(env.EMAIL_MAX_TEMPLATE_DATA_BYTES, "data"),
                        })
                        .strict()
                )
                .min(1, "at least one recipient is required")
                .max(env.EMAIL_BULK_MAX_RECIPIENTS_PER_REQUEST, `at most ${env.EMAIL_BULK_MAX_RECIPIENTS_PER_REQUEST} recipients per request -- upload a large audience across multiple calls`),
        })
        .strict();

const listBulkJobsQuerySchema = z
    .object({
        page: z.coerce.number().int().min(1).default(1),
        limit: z.coerce.number().int().min(1).max(200).optional(),
    })
    .strict();

module.exports = { createBulkJobSchema, buildAddRecipientsSchema, listBulkJobsQuerySchema };
