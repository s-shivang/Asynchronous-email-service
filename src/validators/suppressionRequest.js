// Request/query validation for Phase 10's suppression admin endpoints.
const { z } = require("zod");
const { parseEmailAddress } = require("../utils/emailAddress");

const REASONS = ["BOUNCE", "COMPLAINT", "MANUAL", "BLOCKED", "UNSUBSCRIBED", "POLICY"];

const isoDateTime = z.string().trim().refine((value) => !Number.isNaN(Date.parse(value)), { message: "must be a valid ISO 8601 date/time" });

const paginationSchema = z.object({
    page: z.coerce.number().int().min(1).optional().default(1),
    limit: z.coerce.number().int().min(1).optional(),
});

/**
 * @param {{ maxLimit: number }} options
 */
const buildSuppressionListQuerySchema = ({ maxLimit }) =>
    paginationSchema
        .extend({
            reason: z.enum(REASONS).optional(),
            source: z.string().trim().min(1).max(100).optional(),
            active: z.coerce.boolean().optional(),
            search: z.string().trim().min(1).max(320).optional(),
            created_from: isoDateTime.optional(),
            created_to: isoDateTime.optional(),
        })
        .strict()
        .refine((value) => value.limit === undefined || value.limit <= maxLimit, { message: `limit must be <= ${maxLimit}`, path: ["limit"] })
        .refine((value) => !value.created_from || !value.created_to || Date.parse(value.created_from) <= Date.parse(value.created_to), {
            message: "created_from must not be after created_to",
            path: ["created_from"],
        });

/** POST /internal/suppressions (spec §37: manual suppression is always reason MANUAL -- the reason enum's other values only ever originate from webhook-driven auto-suppression). */
const createSuppressionSchema = z
    .object({
        email: z.string().trim().transform((value, ctx) => {
            const parsed = parseEmailAddress(value);
            if (!parsed.ok) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, message: `email address ${parsed.reason}` });
                return z.NEVER;
            }
            return parsed.address;
        }),
        note: z.string().trim().max(2000).optional(),
    })
    .strict();

/** POST /internal/suppressions/:id/release (spec §38-39). */
const releaseSuppressionSchema = z
    .object({
        release_reason: z.string().trim().max(2000).optional(),
    })
    .strict();

module.exports = { buildSuppressionListQuerySchema, createSuppressionSchema, releaseSuppressionSchema, REASONS };
