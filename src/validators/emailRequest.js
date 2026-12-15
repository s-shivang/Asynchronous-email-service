// Request contract for POST /internal/emails (docs/phase-2-persistence-send-api.md).
// Two content modes, mutually exclusive:
//   TEMPLATE  { template_code, data? }           -- rendered by the worker from Phase 7
//   RAW       { subject, html? | text? }         -- only for callers in EMAIL_RAW_SEND_CALLERS
// Scope (tenant/org/user) is NEVER read from the body; the schema is strict
// so tenant_id/organization_id/password/smtp keys are rejected outright.
const { z } = require("zod");
const { parseEmailAddress } = require("../utils/emailAddress");
const { parseBigIntId } = require("./internalHeaders");
const { findUnsafeRawHtmlReason } = require("../utils/rawHtmlSafety");

const RECIPIENT_TYPES = ["to", "cc", "bcc"];
const RECIPIENT_PRECEDENCE = { TO: 0, CC: 1, BCC: 2 };
const SINGLE_SEND_PRIORITIES = ["critical", "transactional"];
const CLASSIFICATIONS = ["STANDARD", "TEST"];
const CODE_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const TEMPLATE_CODE_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const FORBIDDEN_DATA_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_DATA_DEPTH = 16;
// Phase 14 (attachments): the ONLY attachment fields a caller may ever
// supply. Deliberately never filename/mime/size/url -- those are always
// resolved server-side from the trusted storage/document contract (spec
// 1.2 "Do not trust browser-supplied filename/MIME/size/storage path").
const ATTACHMENT_DISPOSITIONS = ["ATTACHMENT", "INLINE"];
const STORAGE_OBJECT_ID_RE = /^[A-Za-z0-9._:-]+$/;

const bigIntString = z
    .union([z.string(), z.number().int().positive()])
    .transform((value, ctx) => {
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

const recipientSchema = z
    .object({
        type: z.preprocess(
            (v) => (typeof v === "string" ? v.trim().toLowerCase() : v),
            z.enum(RECIPIENT_TYPES, { errorMap: () => ({ message: `type must be one of ${RECIPIENT_TYPES.join(", ")}` }) })
        ),
        email: emailField,
        name: z.string().trim().max(200).optional(),
    })
    .strict();

const attachmentSchema = z
    .object({
        storage_object_id: z.string().trim().min(1).max(200).regex(STORAGE_OBJECT_ID_RE, "must contain only letters, digits, '.', '_', ':' and '-'"),
        disposition: z.enum(ATTACHMENT_DISPOSITIONS).default("ATTACHMENT"),
        content_id: z.string().trim().min(1).max(200).optional(),
    })
    .strict()
    .refine((value) => value.disposition !== "INLINE" || Boolean(value.content_id), { path: ["content_id"], message: "content_id is required for an INLINE attachment" });

/** Reject prototype-pollution keys and excessive nesting anywhere in the payload. */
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

// Validated on the RAW parsed value (not a zod-rebuilt copy) so an own
// "__proto__" key produced by JSON.parse is seen and rejected rather than
// silently dropped.
const jsonObject = (maxBytes, label) =>
    z.unknown().superRefine((value, ctx) => {
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label} must be a JSON object` });
            return;
        }
        inspectPlainData(value, [], ctx);
        const size = Buffer.byteLength(JSON.stringify(value), "utf8");
        if (size > maxBytes) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label} exceeds ${maxBytes} bytes (${size})` });
        }
    });

/**
 * @param {{ EMAIL_MAX_RECIPIENTS_PER_MESSAGE: number, EMAIL_MAX_TEMPLATE_DATA_BYTES: number, EMAIL_MAX_RAW_BODY_BYTES: number, EMAIL_MAX_ATTACHMENTS: number }} env
 */
const buildSendEmailSchema = (env) =>
    z
        .object({
            event_code: z.string().trim().max(100).regex(CODE_RE, "must look like payment.received").optional(),
            template_code: z.string().trim().max(100).regex(TEMPLATE_CODE_RE, "must look like payment_received").optional(),
            recipients: z
                .array(recipientSchema)
                .min(1, "at least one recipient is required")
                .max(env.EMAIL_MAX_RECIPIENTS_PER_MESSAGE, `at most ${env.EMAIL_MAX_RECIPIENTS_PER_MESSAGE} recipients per message`),
            data: jsonObject(env.EMAIL_MAX_TEMPLATE_DATA_BYTES, "data").optional(),
            attachments: z.array(attachmentSchema).max(env.EMAIL_MAX_ATTACHMENTS, `at most ${env.EMAIL_MAX_ATTACHMENTS} attachments per message`).optional(),
            priority: z
                .enum(SINGLE_SEND_PRIORITIES, {
                    errorMap: () => ({ message: `must be one of ${SINGLE_SEND_PRIORITIES.join(", ")} (bulk uses the bulk API)` }),
                })
                .default("transactional"),
            classification: z.enum(CLASSIFICATIONS).default("STANDARD"),
            subject: z.string().trim().min(1).max(998).optional(),
            html: z.string().max(env.EMAIL_MAX_RAW_BODY_BYTES).optional(),
            text: z.string().max(env.EMAIL_MAX_RAW_BODY_BYTES).optional(),
            reply_to: emailField.optional(),
            sender_identity_id: bigIntString.optional(),
            provider_config_id: bigIntString.optional(),
            metadata: jsonObject(4096, "metadata").optional(),
        })
        .strict()
        .superRefine((body, ctx) => {
            const hasTemplate = body.template_code !== undefined;
            const hasRaw = body.subject !== undefined || body.html !== undefined || body.text !== undefined;
            if (hasTemplate && hasRaw) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["template_code"], message: "template_code cannot be combined with subject/html/text" });
            }
            if (!hasTemplate && !hasRaw) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["template_code"], message: "either template_code or subject with html/text is required" });
            }
            if (hasRaw && !hasTemplate) {
                if (body.subject === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["subject"], message: "subject is required for raw content" });
                if (body.html === undefined && body.text === undefined) {
                    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["html"], message: "html or text is required for raw content" });
                }
                if (body.html !== undefined) {
                    // Phase 13 hardening: was a script-only check; now covers
                    // the full prohibited set (iframe/object/embed/form,
                    // javascript: URLs, inline event-handler attributes) --
                    // see rawHtmlSafety.js for why this is a rejection check,
                    // never a silent rewrite.
                    const unsafeReason = findUnsafeRawHtmlReason(body.html);
                    if (unsafeReason) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["html"], message: unsafeReason });
                }
            }
            if (!body.recipients.some((r) => r.type === "to")) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["recipients"], message: "at least one 'to' recipient is required" });
            }
        });

/**
 * Deduplicate validated recipients.
 * Rule: one row per normalized address per message. When an address appears
 * under several types the highest-precedence type wins (TO > CC > BCC);
 * within one type the first occurrence wins (its display name is kept).
 * @returns {{ recipients: Array<{type:'TO'|'CC'|'BCC', email:string, normalized:string, name:string|null}>, duplicatesDropped: number }}
 */
const normalizeRecipients = (recipients) => {
    const byAddress = new Map();
    let duplicatesDropped = 0;
    for (const recipient of recipients) {
        const type = recipient.type.toUpperCase();
        const existing = byAddress.get(recipient.email.normalized);
        if (!existing) {
            byAddress.set(recipient.email.normalized, {
                type,
                email: recipient.email.address,
                normalized: recipient.email.normalized,
                name: recipient.name || null,
            });
            continue;
        }
        duplicatesDropped += 1;
        if (RECIPIENT_PRECEDENCE[type] < RECIPIENT_PRECEDENCE[existing.type]) {
            existing.type = type;
            existing.email = recipient.email.address;
            if (!existing.name && recipient.name) existing.name = recipient.name;
        }
    }
    const order = (a, b) => RECIPIENT_PRECEDENCE[a.type] - RECIPIENT_PRECEDENCE[b.type];
    return { recipients: Array.from(byAddress.values()).sort(order), duplicatesDropped };
};

/**
 * The logical send definition -- exactly the fields that participate in the
 * idempotency fingerprint. Volatile values (request id, headers, user id,
 * timestamps, metadata) are deliberately excluded.
 */
const buildLogicalDefinition = (body, normalizedRecipients) => ({
    content_mode: body.template_code !== undefined ? "TEMPLATE" : "RAW",
    event_code: body.event_code ?? null,
    template_code: body.template_code ?? null,
    subject: body.subject ?? null,
    html: body.html ?? null,
    text: body.text ?? null,
    data: body.data ?? null,
    priority: body.priority,
    classification: body.classification,
    reply_to: body.reply_to ? body.reply_to.normalized : null,
    sender_identity_id: body.sender_identity_id ?? null,
    provider_config_id: body.provider_config_id ?? null,
    recipients: [...normalizedRecipients]
        .sort((a, b) => (a.normalized < b.normalized ? -1 : a.normalized > b.normalized ? 1 : 0))
        .map((r) => ({ type: r.type, email: r.normalized })),
    attachments: (body.attachments ?? [])
        .map((a) => ({ storage_object_id: a.storage_object_id, disposition: a.disposition, content_id: a.content_id ?? null }))
        .sort((a, b) => (a.storage_object_id < b.storage_object_id ? -1 : a.storage_object_id > b.storage_object_id ? 1 : 0)),
});

module.exports = {
    buildSendEmailSchema,
    normalizeRecipients,
    buildLogicalDefinition,
    RECIPIENT_TYPES,
    SINGLE_SEND_PRIORITIES,
    CLASSIFICATIONS,
};
