// Query validation for Phase 10's webhook-event admin endpoints. Enums
// mirror the exact CHECK constraints migration 007 carries.
const { z } = require("zod");
const { parseBigIntId } = require("./internalHeaders");
const { parseEmailAddress } = require("../utils/emailAddress");

const NORMALIZED_TYPES = ["DELIVERED", "BOUNCED", "COMPLAINED", "DEFERRED", "REJECTED", "DROPPED", "UNKNOWN"];
const PROCESSING_STATUSES = ["RECEIVED", "PROCESSING", "PROCESSED", "FAILED", "UNMATCHED"];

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
const buildWebhookEventListQuerySchema = ({ maxLimit }) =>
    paginationSchema
        .extend({
            provider_code: z.string().trim().min(1).max(64).optional(),
            normalized_type: z.enum(NORMALIZED_TYPES).optional(),
            processing_status: z.enum(PROCESSING_STATUSES).optional(),
            email_id: bigIntIdString.optional(),
            recipient_email: z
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
            received_from: isoDateTime.optional(),
            received_to: isoDateTime.optional(),
        })
        .strict()
        .refine((value) => value.limit === undefined || value.limit <= maxLimit, { message: `limit must be <= ${maxLimit}`, path: ["limit"] })
        .refine((value) => !value.received_from || !value.received_to || Date.parse(value.received_from) <= Date.parse(value.received_to), {
            message: "received_from must not be after received_to",
            path: ["received_from"],
        });

module.exports = { buildWebhookEventListQuerySchema, NORMALIZED_TYPES, PROCESSING_STATUSES };
