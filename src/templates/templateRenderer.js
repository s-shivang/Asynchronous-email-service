// Single template renderer used by preview, acceptance-time send, and test-send.
// Validates variables against variable_schema and substitutes {{variable}} tokens
// using templateCompiler.js (HTML-escaped in html_template, unescaped in
// subject_template and text_template).
const { compileString } = require("./templateCompiler");
const { validateVariableData } = require("./templateVariables");

class TemplateRenderError extends Error {
    constructor(message, errors) {
        super(message);
        this.name = "TemplateRenderError";
        this.errors = errors;
    }
}

const EMPTY_VARIABLE_SCHEMA = Object.freeze({ type: "object", required: [], properties: {} });

/**
 * @param {{ template: { subject_template?: string|null, html_template?: string|null, text_template?: string|null, variable_schema?: object|null },
 *           data?: object,
 *           mode?: "send"|"preview",
 *           maxHtmlBytes?: number }} input
 * @returns {{ subject: string, html: string|null, text: string|null, warnings: string[] }}
 * @throws {TemplateRenderError} in "send" mode when required variables fail validation or HTML exceeds maxHtmlBytes
 */
const renderTemplate = ({ template, data = {}, mode = "preview", maxHtmlBytes }) => {
    const warnings = [];
    const variableSchema = template.variable_schema || EMPTY_VARIABLE_SCHEMA;
    const variableCheck = validateVariableData(variableSchema, data, { mode: mode === "send" ? "strict" : "warn" });
    if (mode === "send" && !variableCheck.ok) {
        throw new TemplateRenderError("template variable validation failed", variableCheck.errors);
    }
    for (const warning of variableCheck.warnings) {
        warnings.push(`${warning.path}: ${warning.message}`);
    }

    const subjectResult = compileString(template.subject_template || "", data, { escape: false });
    for (const path of subjectResult.missing) {
        warnings.push(`subject: variable "${path}" was not provided`);
    }

    let html = null;
    if (typeof template.html_template === "string" && template.html_template.length > 0) {
        const htmlResult = compileString(template.html_template, data, { escape: true });
        for (const path of htmlResult.missing) {
            warnings.push(`html: variable "${path}" was not provided`);
        }
        html = htmlResult.text;
    }

    let text = null;
    if (typeof template.text_template === "string" && template.text_template.length > 0) {
        const textResult = compileString(template.text_template, data, { escape: false });
        for (const path of textResult.missing) {
            warnings.push(`text: variable "${path}" was not provided`);
        }
        text = textResult.text.trim();
    }

    if (html && maxHtmlBytes && Buffer.byteLength(html, "utf8") > maxHtmlBytes) {
        if (mode === "send") {
            throw new TemplateRenderError("rendered HTML exceeds the configured size limit", [{ path: "html", message: `exceeds ${maxHtmlBytes} bytes` }]);
        }
        warnings.push(`rendered HTML exceeds ${maxHtmlBytes} bytes`);
    }

    return {
        subject: subjectResult.text.trim(),
        html,
        text,
        warnings,
    };
};

module.exports = { renderTemplate, TemplateRenderError };
