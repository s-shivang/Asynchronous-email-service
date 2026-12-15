// Request contracts for /internal/senders. Scope is never read from the
// body; provider_config_id must resolve inside the caller's own tenant/org
// (enforced by senderIdentity.service.js, not here).
const { z } = require("zod");
const { parseBigIntId } = require("./internalHeaders");

const VERIFICATION_STATUSES = ["UNVERIFIED", "PENDING", "VERIFIED", "FAILED"];

const bigIntString = z.union([z.string(), z.number().int().positive()]).transform((value, ctx) => {
    const parsed = parseBigIntId(value);
    if (!parsed.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `must be a positive integer id (${parsed.reason})` });
        return z.NEVER;
    }
    return parsed.value;
});

const createSenderIdentitySchema = z
    .object({
        provider_config_id: bigIntString,
        display_name: z.string().trim().min(1).max(200),
        email_address: z.string().trim().min(3).max(320),
        active: z.boolean().optional().default(true),
        is_default: z.boolean().optional().default(false),
    })
    .strict();

const updateSenderIdentitySchema = z
    .object({
        display_name: z.string().trim().min(1).max(200).optional(),
        verification_status: z.enum(VERIFICATION_STATUSES).optional(),
        active: z.boolean().optional(),
        is_default: z.boolean().optional(),
    })
    .strict()
    .refine((value) => Object.keys(value).length > 0, { message: "at least one field must be provided" });

module.exports = { createSenderIdentitySchema, updateSenderIdentitySchema, VERIFICATION_STATUSES };
