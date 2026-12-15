// Controlled designer JSON (spec §13-15): a template/layout body is a
// { version, blocks: [...] } tree of typed, structured blocks -- never raw
// HTML, never a script/iframe, never a javascript:/data: URL. This is the
// ONLY shape templateCompiler/blockRenderer ever consume, so "no arbitrary
// executable HTML" is enforced by construction: there is no block type whose
// props accept a raw HTML string.
const { z } = require("zod");

const BLOCK_TYPES = Object.freeze(["heading", "text", "image", "button", "divider", "spacer", "columns", "logo", "footer"]);
const BLOCK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_URL_SCHEMES = Object.freeze(["https:", "http:", "mailto:"]);

/** True for an https:/http:/mailto: URL, or a bare {{variable}} token resolved at render time. */
const isSafeUrlLiteral = (value) => {
    if (typeof value !== "string" || value.length === 0) return false;
    if (/^\{\{\s*[a-zA-Z0-9_.]+\s*\}\}$/.test(value.trim())) return true; // pure variable reference, validated for real at render time
    try {
        const url = new URL(value);
        return SAFE_URL_SCHEMES.includes(url.protocol);
    } catch {
        return false;
    }
};

const safeUrl = (label) =>
    z.string().trim().min(1).max(2000).refine(isSafeUrlLiteral, { message: `${label} must be an https:, http:, or mailto: URL (or a {{variable}} reference)` });

// Phase 13 fix: color fields were previously `z.string().max(30)` -- any
// string up to 30 chars, inserted directly into an HTML `style="..."`
// attribute by templateCompiler/blockRenderer. A value containing a `"`
// could close the attribute early and inject arbitrary attributes/markup
// (e.g. `red" onmouseover="...`), which undermines the whole point of this
// controlled designer schema ("no arbitrary injected attributes" was true
// for every OTHER field, but not this one). Strict allowlist rather than
// escaping: a color field has no legitimate reason to need anything outside
// hex/rgb/rgba/a small named-color set, so validating the shape at the
// schema boundary is simpler and more robust than escaping at render time.
const NAMED_COLORS = new Set([
    "black", "white", "red", "green", "blue", "yellow", "orange", "purple", "pink",
    "gray", "grey", "silver", "maroon", "navy", "teal", "olive", "lime", "aqua",
    "fuchsia", "brown", "beige", "ivory", "transparent", "inherit",
]);
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const RGB_COLOR_RE = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)$/;
const isSafeColor = (value) => HEX_COLOR_RE.test(value) || RGB_COLOR_RE.test(value) || NAMED_COLORS.has(value.trim().toLowerCase());
const safeColor = () => z.string().trim().max(30).refine(isSafeColor, { message: "must be a hex color (#RGB or #RRGGBB), rgb()/rgba(), or a common color name" });

/** Short inline text -- may contain {{variable}} tokens, never raw HTML. */
const richText = (max = 5000) => z.string().max(max);

const headingProps = z.object({ text: richText(500), level: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2), align: z.enum(["left", "center", "right"]).default("left") }).strict();
const textProps = z.object({ text: richText(20000), align: z.enum(["left", "center", "right"]).default("left") }).strict();
const imageProps = z
    .object({ src: safeUrl("image src"), alt: z.string().max(300).default(""), width: z.number().int().positive().max(1200).optional(), href: safeUrl("image href").optional() })
    .strict();
const buttonProps = z.object({ text: richText(200), href: safeUrl("button href"), align: z.enum(["left", "center", "right"]).default("center"), color: safeColor().optional(), textColor: safeColor().optional() }).strict();
const dividerProps = z.object({ color: safeColor().optional() }).strict();
const spacerProps = z.object({ height: z.number().int().min(1).max(200).default(16) }).strict();
const logoProps = z.object({ src: safeUrl("logo src"), alt: z.string().max(300).default(""), width: z.number().int().positive().max(400).default(120), href: safeUrl("logo href").optional() }).strict();
const footerProps = z.object({ text: richText(5000), align: z.enum(["left", "center", "right"]).default("center") }).strict();

const columnsProps = z.lazy(() =>
    z
        .object({
            columns: z
                .array(z.object({ blocks: z.array(blockSchema).max(10) }).strict())
                .min(1)
                .max(4),
        })
        .strict()
);

const blockSchema = z.lazy(() =>
    z.discriminatedUnion("type", [
        z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("heading"), props: headingProps }).strict(),
        z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("text"), props: textProps }).strict(),
        z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("image"), props: imageProps }).strict(),
        z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("button"), props: buttonProps }).strict(),
        z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("divider"), props: dividerProps }).strict(),
        z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("spacer"), props: spacerProps }).strict(),
        z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("columns"), props: columnsProps }).strict(),
        z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("logo"), props: logoProps }).strict(),
        z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("footer"), props: footerProps }).strict(),
    ])
);

const designerSchemaShape = z
    .object({
        version: z.literal(1),
        blocks: z.array(blockSchema).max(200),
    })
    .strict();

/** Collects every block id in the tree (columns recurse), in document order. */
const collectBlockIds = (blocks, out = []) => {
    for (const block of blocks) {
        out.push(block.id);
        if (block.type === "columns") {
            for (const column of block.props.columns) collectBlockIds(column.blocks, out);
        }
    }
    return out;
};

/**
 * Validate a designer JSON tree structurally: known shape (zod), every block
 * id present/stable, no duplicate ids anywhere in the tree (spec §14).
 * @returns {{ ok: true, value: object } | { ok: false, errors: string[] }}
 */
const validateDesignerSchema = (input) => {
    const parsed = designerSchemaShape.safeParse(input);
    if (!parsed.success) {
        return { ok: false, errors: parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`) };
    }
    const ids = collectBlockIds(parsed.data.blocks);
    const seen = new Set();
    const duplicates = new Set();
    for (const id of ids) {
        if (seen.has(id)) duplicates.add(id);
        seen.add(id);
    }
    if (duplicates.size > 0) {
        return { ok: false, errors: [`duplicate block id(s): ${Array.from(duplicates).join(", ")}`] };
    }
    return { ok: true, value: parsed.data };
};

/** Layouts reuse a restricted subset of blocks for header/footer (no columns -- keeps the shell simple/deterministic). */
const layoutBlockSchema = z.discriminatedUnion("type", [
    z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("logo"), props: logoProps }).strict(),
    z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("text"), props: textProps }).strict(),
    z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("divider"), props: dividerProps }).strict(),
    z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("spacer"), props: spacerProps }).strict(),
    z.object({ id: z.string().regex(BLOCK_ID_RE), type: z.literal("footer"), props: footerProps }).strict(),
]);

const layoutStylesSchema = z
    .object({
        maxWidthPx: z.number().int().min(320).max(900).default(600),
        backgroundColor: safeColor().default("#f4f4f5"),
        contentBackgroundColor: safeColor().default("#ffffff"),
        textColor: safeColor().default("#111111"),
    })
    .strict()
    .default({ maxWidthPx: 600, backgroundColor: "#f4f4f5", contentBackgroundColor: "#ffffff", textColor: "#111111" });

const layoutDesignerSchemaShape = z
    .object({
        version: z.literal(1),
        styles: layoutStylesSchema,
        header: z.array(layoutBlockSchema).max(20),
        footer: z.array(layoutBlockSchema).max(20),
    })
    .strict();

const validateLayoutDesignerSchema = (input) => {
    const parsed = layoutDesignerSchemaShape.safeParse(input);
    if (!parsed.success) {
        return { ok: false, errors: parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`) };
    }
    const ids = [...collectBlockIds(parsed.data.header), ...collectBlockIds(parsed.data.footer)];
    const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
    if (duplicates.length > 0) {
        return { ok: false, errors: [`duplicate block id(s): ${Array.from(new Set(duplicates)).join(", ")}`] };
    }
    return { ok: true, value: parsed.data };
};

module.exports = {
    BLOCK_TYPES,
    BLOCK_ID_RE,
    SAFE_URL_SCHEMES,
    isSafeUrlLiteral,
    isSafeColor,
    validateDesignerSchema,
    validateLayoutDesignerSchema,
    collectBlockIds,
};
