// Restricted templating engine (spec §16): substitutes {{variable.path}}
// tokens in plain-text strings (subject/preheader/block text props) against
// a resolved data object. Deliberately NOT Handlebars/Mustache/Liquid --
// there is no helper syntax, no block logic ({{#if}}), no partials, nothing
// to `eval`/`new Function` -- a token is either a recognized dot-path
// (substituted, HTML-escaped by default) or left as literal, harmless text.
// This is the ONE compiler used by both preview and real send (spec §18).
const { resolvePath } = require("./templateVariables");

const TOKEN_RE = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)*)\s*\}\}/g;

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** HTML-escaping is the default and only mode (spec §23): no "trusted" raw-insertion path exists in this compiler. */
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);

const stringifyValue = (value) => {
    if (value instanceof Date) return value.toISOString();
    if (value === null || value === undefined) return "";
    return String(value);
};

/**
 * Compile a plain-text template string against `data`, tracking which
 * referenced paths were missing (for warnings) -- the caller decides whether
 * a missing variable is fatal (real send) or advisory (preview); this
 * compiler only ever substitutes, it never throws for missing data.
 * @param {{ escape?: boolean }} [options] escape defaults to true (HTML output); pass false for plain-text output.
 * @returns {{ text: string, missing: string[] }}
 */
const compileString = (template, data, { escape = true } = {}) => {
    if (typeof template !== "string" || template.length === 0) return { text: "", missing: [] };
    const missing = [];
    const text = template.replace(TOKEN_RE, (match, path) => {
        const value = resolvePath(data, path);
        if (value === undefined || value === null) {
            missing.push(path);
            return "";
        }
        const rendered = stringifyValue(value);
        return escape ? escapeHtml(rendered) : rendered;
    });
    return { text, missing: Array.from(new Set(missing)) };
};

module.exports = { compileString, escapeHtml, TOKEN_RE };
