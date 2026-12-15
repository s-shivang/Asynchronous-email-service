// Query/body validation for Phase 6's delivery-administration endpoints.
// Every enum here mirrors the exact CHECK constraint the column carries
// (migrations 002/003) -- an unrecognized value is rejected, never silently
// ignored or passed through to SQL.
const { z } = require("zod");
const { parseBigIntId } = require("./internalHeaders");
const { parseEmailAddress } = require("../utils/emailAddress");

const EMAIL_STATUSES = ["QUEUED", "PROCESSING", "RETRY_WAIT", "ACCEPTED", "DELIVERED", "PARTIALLY_DELIVERED", "BOUNCED", "COMPLAINED", "FAILED_TERMINAL", "CANCELLED", "SUPPRESSED", "DELIVERY_UNKNOWN"];
const PRIORITIES = ["critical", "transactional", "bulk"];
const CONTENT_MODES = ["TEMPLATE", "RAW"];
const DLQ_STATUSES = ["OPEN", "REDRIVEN", "RESOLVED"];
const ERROR_CLASSES = ["RETRYABLE", "PERMANENT", "AMBIGUOUS", "POLICY"];

const bigIntIdString = z.string().trim().transform((value, ctx) => {
    const parsed = parseBigIntId(value);
    if (!parsed.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `must be a positive integer id (${parsed.reason})` });
        return z.NEVER;
    }
    return parsed.value;
});

const isoDateTime = z.string().trim().refine((value) => !Number.isNaN(Date.parse(value)), { message: "must be a valid ISO 8601 date/time" });

const paginationSchema = z.object({
    page: z.coerce.number().int().min(1).optional().default(1),
    limit: z.coerce.number().int().min(1).optional(),
});

/**
 * @param {{ maxLimit: number }} options
 */
const buildMessageListQuerySchema = ({ maxLimit }) =>
    paginationSchema
        .extend({
            status: z.enum(EMAIL_STATUSES).optional(),
            priority: z.enum(PRIORITIES).optional(),
            content_mode: z.enum(CONTENT_MODES).optional(),
            event_code: z.string().trim().min(1).max(100).optional(),
            template_code: z.string().trim().min(1).max(100).optional(),
            provider_config_id: bigIntIdString.optional(),
            sender_identity_id: bigIntIdString.optional(),
            recipient: z
                .string()
                .trim()
                .transform((value, ctx) => {
                    const parsed = parseEmailAddress(value);
                    if (!parsed.ok) {
                        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `recipient email address ${parsed.reason}` });
                        return z.NEVER;
                    }
                    return parsed.normalized;
                })
                .optional(),
            created_from: isoDateTime.optional(),
            created_to: isoDateTime.optional(),
            request_id: z.string().trim().min(1).max(128).optional(),
            idempotency_key: z.string().trim().min(1).max(200).optional(),
        })
        .strict()
        .refine((value) => value.limit === undefined || value.limit <= maxLimit, { message: `limit must be <= ${maxLimit}`, path: ["limit"] })
        .refine((value) => !value.created_from || !value.created_to || Date.parse(value.created_from) <= Date.parse(value.created_to), {
            message: "created_from must not be after created_to",
            path: ["created_from"],
        });

/**
 * @param {{ maxLimit: number }} options
 */
const buildDlqListQuerySchema = ({ maxLimit }) =>
    paginationSchema
        .extend({
            status: z.enum(DLQ_STATUSES).optional(),
            error_class: z.enum(ERROR_CLASSES).optional(),
            error_code: z.string().trim().min(1).max(64).optional(),
            source_queue: z.string().trim().min(1).max(40).optional(),
            created_from: isoDateTime.optional(),
            created_to: isoDateTime.optional(),
        })
        .strict()
        .refine((value) => value.limit === undefined || value.limit <= maxLimit, { message: `limit must be <= ${maxLimit}`, path: ["limit"] })
        .refine((value) => !value.created_from || !value.created_to || Date.parse(value.created_from) <= Date.parse(value.created_to), {
            message: "created_from must not be after created_to",
            path: ["created_from"],
        });

const summaryQuerySchema = z
    .object({
        from: isoDateTime.optional(),
        to: isoDateTime.optional(),
    })
    .strict()
    .refine((value) => !value.from || !value.to || Date.parse(value.from) <= Date.parse(value.to), { message: "from must not be after to", path: ["from"] });

module.exports = { buildMessageListQuerySchema, buildDlqListQuerySchema, summaryQuerySchema, EMAIL_STATUSES, PRIORITIES, CONTENT_MODES, DLQ_STATUSES, ERROR_CLASSES };
