const { z } = require("zod");

const SCOPE_TYPES = ["PLATFORM", "TENANT", "ORGANIZATION"];
const LAYOUT_CODE_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
const designerSchemaField = z.object({ version: z.number().int() }).passthrough().optional();

const createLayoutSchema = z
    .object({
        scope_type: z.enum(SCOPE_TYPES),
        layout_code: z.string().trim().min(1).max(100).regex(LAYOUT_CODE_RE, "must look like default_layout"),
        name: z.string().trim().min(1).max(200),
        designer_schema: designerSchemaField,
    })
    .strict();

const updateLayoutSchema = z
    .object({
        name: z.string().trim().min(1).max(200).optional(),
        designer_schema: designerSchemaField,
        active: z.boolean().optional(),
    })
    .strict()
    .refine((body) => Object.keys(body).length > 0, { message: "at least one field is required" });

module.exports = { SCOPE_TYPES, createLayoutSchema, updateLayoutSchema };
