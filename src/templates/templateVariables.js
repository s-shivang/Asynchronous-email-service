// Variable schema validation (spec §19-22). A template version's
// variable_schema is a small JSON-Schema-like shape:
//   { type: "object", required: ["customer.name"], properties: { "customer.name": { type: "string" } } }
// Property keys are dot-paths resolved against the render/send data object.
// Typed validation (spec §20) covers string/number/boolean/date/currency/url.
// Policy (spec §22): unknown/extra data keys are ALWAYS allowed (never
// rejected) -- the renderer simply never references anything not declared in
// the schema, so an extra field is inert, never an error.
const { z } = require("zod");

const SUPPORTED_TYPES = Object.freeze(["string", "number", "boolean", "date", "currency", "url"]);
const VAR_PATH_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)*$/;

const propertySchema = z
    .object({
        type: z.enum(SUPPORTED_TYPES),
        description: z.string().max(300).optional(),
    })
    .strict();

const variableSchemaShape = z
    .object({
        type: z.literal("object"),
        required: z.array(z.string().regex(VAR_PATH_RE)).max(200).default([]),
        properties: z.record(z.string().regex(VAR_PATH_RE), propertySchema).default({}),
    })
    .strict()
    .superRefine((value, ctx) => {
        for (const path of value.required) {
            if (!(path in value.properties)) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["required"], message: `"${path}" is required but has no properties[] entry` });
            }
        }
    });

/** @returns {{ ok: true, value: object } | { ok: false, errors: string[] }} */
const validateVariableSchema = (input) => {
    const parsed = variableSchemaShape.safeParse(input);
    if (!parsed.success) {
        return { ok: false, errors: parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`) };
    }
    return { ok: true, value: parsed.data };
};

/**
 * Dot-path lookup against a plain object; returns undefined for a missing/
 * unresolvable path. Only OWN properties are ever resolved -- never the
 * prototype chain (e.g. "constructor", "toString") -- so a template can
 * never accidentally render internal object machinery, even against an
 * empty/sparse data object.
 */
const resolvePath = (data, path) => {
    if (data === null || typeof data !== "object") return undefined;
    return path.split(".").reduce((acc, key) => {
        if (acc === null || typeof acc !== "object" || !Object.prototype.hasOwnProperty.call(acc, key)) return undefined;
        return acc[key];
    }, data);
};

const CURRENCY_RE = /^-?\d+(\.\d{1,4})?$/;
const URL_RE = /^https?:\/\/[^\s]+$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

const isTypeValid = (type, value) => {
    switch (type) {
        case "string":
            return typeof value === "string";
        case "number":
            return typeof value === "number" && Number.isFinite(value);
        case "boolean":
            return typeof value === "boolean";
        case "date":
            return (value instanceof Date && !Number.isNaN(value.getTime())) || (typeof value === "string" && DATE_RE.test(value));
        case "currency":
            return typeof value === "number" ? Number.isFinite(value) : typeof value === "string" && CURRENCY_RE.test(value);
        case "url":
            return typeof value === "string" && URL_RE.test(value);
        default:
            return false;
    }
};

/**
 * Validate `data` against a (already-validated) variable schema.
 * @param {{ mode: "strict"|"warn" }} [options] "strict" (real sends, spec §21):
 *   a missing required variable is an error. "warn" (preview, spec §21): the
 *   same condition is reported as a warning, never blocks rendering.
 * @returns {{ ok: boolean, errors: Array<{path:string, message:string}>, warnings: Array<{path:string, message:string}> }}
 */
const validateVariableData = (variableSchema, data, { mode = "strict" } = {}) => {
    const errors = [];
    const warnings = [];
    const required = new Set(variableSchema.required || []);
    const properties = variableSchema.properties || {};

    for (const path of Object.keys(properties)) {
        const value = resolvePath(data, path);
        const missing = value === undefined || value === null;
        if (missing) {
            if (required.has(path)) {
                const entry = { path, message: `required variable "${path}" is missing` };
                if (mode === "strict") errors.push(entry);
                else warnings.push(entry);
            }
            continue;
        }
        const { type } = properties[path];
        if (!isTypeValid(type, value)) {
            const entry = { path, message: `variable "${path}" must be of type ${type}` };
            if (mode === "strict") errors.push(entry);
            else warnings.push(entry);
        }
    }

    return { ok: errors.length === 0, errors, warnings };
};

module.exports = { SUPPORTED_TYPES, validateVariableSchema, validateVariableData, resolvePath };
