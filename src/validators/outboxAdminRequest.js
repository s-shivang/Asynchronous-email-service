// Query validation for the Phase 13 outbox admin endpoints.
const { z } = require("zod");

const OUTBOX_STATUSES = ["PENDING", "PUBLISHED", "PUBLISH_FAILED", "CANCELLED"];

const paginationSchema = z.object({
    page: z.coerce.number().int().min(1).optional().default(1),
    limit: z.coerce.number().int().min(1).optional(),
});

/**
 * @param {{ maxLimit: number }} options
 */
const buildOutboxListQuerySchema = ({ maxLimit }) =>
    paginationSchema
        .extend({ status: z.enum(OUTBOX_STATUSES).optional() })
        .strict()
        .refine((value) => value.limit === undefined || value.limit <= maxLimit, { message: `limit must be <= ${maxLimit}`, path: ["limit"] });

module.exports = { buildOutboxListQuerySchema, OUTBOX_STATUSES };
