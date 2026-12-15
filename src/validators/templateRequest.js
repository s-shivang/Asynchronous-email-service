// Request contracts for /internal/templates (Phase 7). Scope (tenant/org) is
// never read from the body -- only scope_type is, and template.service.js
// derives the actual tenant_id/organization_id from req.internalContext,
// exactly like every other write in this service.
const { z } = require("zod");

const SCOPE_TYPES = ["PLATFORM", "TENANT", "ORGANIZATION"];
const TEMPLATE_CODE_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const CATEGORY_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

const designerSchemaField = z.object({ version: z.number().int(), blocks: z.array(z.unknown()) }).passthrough().optional();
const variableSchemaField = z.object({ type: z.literal("object") }).passthrough().optional();

const createTemplateSchema = z
    .object({
        scope_type: z.enum(SCOPE_TYPES),
        template_code: z.string().trim().min(1).max(100).regex(TEMPLATE_CODE_RE, "must look like payment_received"),
        name: z.string().trim().min(1).max(200),
        description: z.string().trim().max(2000).optional(),
        category: z.string().trim().max(50).regex(CATEGORY_RE).optional(),
        event_code: z.string().trim().max(100).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/).optional(),
    })
    .strict();

const updateTemplateSchema = z
    .object({
        name: z.string().trim().min(1).max(200).optional(),
        description: z.string().trim().max(2000).nullable().optional(),
        category: z.string().trim().max(50).regex(CATEGORY_RE).nullable().optional(),
        event_code: z.string().trim().max(100).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/).nullable().optional(),
        active: z.boolean().optional(),
    })
    .strict()
    .refine((body) => Object.keys(body).length > 0, { message: "at least one field is required" });

const bigIntIdField = z.union([z.string().regex(/^[1-9][0-9]*$/), z.number().int().positive()]).transform(String);

const createVersionSchema = z
    .object({ source_version_id: bigIntIdField.optional() })
    .strict();

const updateVersionSchema = z
    .object({
        subject_template: z.string().trim().max(998).optional(),
        preheader: z.string().trim().max(500).optional(),
        designer_schema: designerSchemaField,
        variable_schema: variableSchemaField,
        sample_data: z.record(z.string(), z.unknown()).nullable().optional(),
        layout_id: bigIntIdField.nullable().optional(),
        if_unmodified_since: z.string().datetime({ offset: true }).optional(),
    })
    .strict()
    .refine((body) => Object.keys(body).some((k) => k !== "if_unmodified_since"), { message: "at least one editable field is required" });

const previewSchema = z
    .object({
        version_id: bigIntIdField.optional(),
        sample_data: z.record(z.string(), z.unknown()).optional(),
    })
    .strict();

const rollbackSchema = z.object({ target_version_id: bigIntIdField }).strict();

const testSendSchema = z
    .object({
        version_id: bigIntIdField.optional(),
        sample_data: z.record(z.string(), z.unknown()).optional(),
        recipient: z
            .object({ email: z.string().trim().email().max(320), name: z.string().trim().max(200).optional() })
            .strict(),
        provider_config_id: bigIntIdField.optional(),
        sender_identity_id: bigIntIdField.optional(),
    })
    .strict();

const listQuerySchema = ({ defaultLimit, maxLimit }) =>
    z
        .object({
            page: z.coerce.number().int().min(1).default(1),
            limit: z.coerce.number().int().min(1).max(maxLimit).default(defaultLimit),
            status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional(),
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
    createVersionSchema,
    updateVersionSchema,
    previewSchema,
    rollbackSchema,
    testSendSchema,
    listQuerySchema,
};
