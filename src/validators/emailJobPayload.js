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

// Phase 15 (Workstream 2, Platform/System Email): a PLATFORM-scoped
// email_outbox row has tenant_id = organization_id = NULL (never a fake
// tenant_id = 1 -- see migration 012), and the publisher copies those
// columns verbatim into the job payload (outboxPublisher.service.js). Both
// fields must therefore accept null as well as a real bigint string --
// this validator's job is to reject a genuinely MALFORMED payload, not to
// reject a legitimate platform send.
const bigIntStringOrNull = z.union([bigIntString, z.null()]);

const emailJobPayloadSchema = z
    .object({
        emailId: bigIntString,
        tenantId: bigIntStringOrNull,
        organizationId: bigIntStringOrNull,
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
