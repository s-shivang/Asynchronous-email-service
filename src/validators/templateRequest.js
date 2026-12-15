// Request contracts for /internal/templates (simple single-version template CRUD).
// Scope (tenant_id, organization_id) always comes from req.internalContext, never the body.
const { z } = require("zod");
const { findUnsafeRawHtmlReason } = require("../utils/rawHtmlSafety");

const SCOPE_TYPES = ["TENANT", "ORGANIZATION"];
const TEMPLATE_CODE_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const CATEGORY_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

const variableSchemaField = z.object({ type: z.literal("object") }).passthrough().optional();

const safeHtmlTemplate = z
    .string()
    .max(512000)
    .superRefine((html, ctx) => {
        const unsafeReason = findUnsafeRawHtmlReason(html);
        if (unsafeReason) ctx.addIssue({ code: z.ZodIssueCode.custom, message: unsafeReason });
    });

const createTemplateSchema = z
    .object({
        scope_type: z.enum(SCOPE_TYPES).default("ORGANIZATION"),
        template_code: z.string().trim().min(1).max(100).regex(TEMPLATE_CODE_RE, "must look like payment_received"),
        name: z.string().trim().min(1).max(200),
        description: z.string().trim().max(2000).optional(),
        category: z.string().trim().max(50).regex(CATEGORY_RE).optional(),
        event_code: z.string().trim().max(100).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/).optional(),
        subject_template: z.string().trim().min(1).max(998),
        html_template: safeHtmlTemplate.optional(),
        text_template: z.string().max(512000).optional(),
        variable_schema: variableSchemaField,
        sample_data: z.record(z.string(), z.unknown()).nullable().optional(),
        active: z.boolean().default(true),
    })
    .strict()
    .refine((body) => Boolean(body.html_template) || Boolean(body.text_template), {
        message: "html_template or text_template is required",
        path: ["html_template"],
    });

const updateTemplateSchema = z
    .object({
        name: z.string().trim().min(1).max(200).optional(),
        description: z.string().trim().max(2000).nullable().optional(),
        category: z.string().trim().max(50).regex(CATEGORY_RE).nullable().optional(),
        event_code: z.string().trim().max(100).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/).nullable().optional(),
        subject_template: z.string().trim().min(1).max(998).optional(),
        html_template: safeHtmlTemplate.nullable().optional(),
        text_template: z.string().max(512000).nullable().optional(),
        variable_schema: variableSchemaField,
        sample_data: z.record(z.string(), z.unknown()).nullable().optional(),
        active: z.boolean().optional(),
    })
    .strict()
    .refine((body) => Object.keys(body).length > 0, { message: "at least one field is required" });

const previewSchema = z
    .object({
        sample_data: z.record(z.string(), z.unknown()).optional(),
    })
    .strict();

const testSendSchema = z
    .object({
        sample_data: z.record(z.string(), z.unknown()).optional(),
        recipient: z
            .object({ email: z.string().trim().email().max(320), name: z.string().trim().max(200).optional() })
            .strict(),
    })
    .strict();

const listQuerySchema = ({ defaultLimit, maxLimit }) =>
    z
        .object({
            page: z.coerce.number().int().min(1).default(1),
            limit: z.coerce.number().int().min(1).max(maxLimit).default(defaultLimit),
            active: z.coerce.boolean().optional(),
            scope_type: z.enum(SCOPE_TYPES).optional(),
            category: z.string().trim().max(50).optional(),
            event_code: z.string().trim().max(100).optional(),
            search: z.string().trim().max(200).optional(),
            include_archived: z.coerce.boolean().optional(),
        })
        .strict();

module.exports = {
    SCOPE_TYPES,
    TEMPLATE_CODE_RE,
    createTemplateSchema,
    updateTemplateSchema,
    previewSchema,
    testSendSchema,
    listQuerySchema,
};
