// Shape of the minimal BullMQ job payload written by the outbox publisher
// (docs/phase-3-queue-reliability.md §"Queue payload"). Ids are BIGINT
// strings; the worker treats the payload as a pointer only and re-fetches
// everything authoritative from PostgreSQL -- this validator exists purely
// to reject a malformed/corrupt job defensively, never to carry content.
const { z } = require("zod");
const { parseBigIntId } = require("./internalHeaders");

const bigIntString = z.string().superRefine((value, ctx) => {
    const parsed = parseBigIntId(value);
    if (!parsed.ok) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `must be a positive integer id (${parsed.reason})` });
});

const emailJobPayloadSchema = z
    .object({
        emailId: bigIntString,
        tenantId: bigIntString,
        organizationId: bigIntString,
        queueName: z.string().min(1).max(40),
        outboxId: bigIntString,
    })
    .strict();

/**
 * @param {unknown} payload
 * @returns {{ ok: true, value: object } | { ok: false, reason: string }}
 */
const parseEmailJobPayload = (payload) => {
    const result = emailJobPayloadSchema.safeParse(payload);
    if (!result.success) {
        return { ok: false, reason: result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") };
    }
    return { ok: true, value: result.data };
};

module.exports = { emailJobPayloadSchema, parseEmailJobPayload };
