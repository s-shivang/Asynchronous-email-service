// The ONE renderer used by preview, publish-time compilation, and real send
// (spec §18: "PREVIEW and REAL SEND must use the SAME renderer" -- never two
// implementations). Pure function of (version, layout, data) -> deterministic
// subject/html/text/warnings. No I/O, no DB, no network -- callers load the
// version/layout rows once and pass them in (spec §57: avoid repeated
// queries per block).
const { compileString } = require("./templateCompiler");
const { renderBlock } = require("./blockRenderer");
const { validateVariableData } = require("./templateVariables");

class TemplateRenderError extends Error {
    constructor(message, errors) {
        super(message);
        this.name = "TemplateRenderError";
        this.errors = errors;
    }
}

const DEFAULT_STYLES = { maxWidthPx: 600, backgroundColor: "#f4f4f5", contentBackgroundColor: "#ffffff", textColor: "#111111" };

const wrapHtml = (bodyRowsHtml, styles) => {
    const s = { ...DEFAULT_STYLES, ...(styles || {}) };
    return [
        `<!doctype html><html><body style="margin:0;padding:0;background-color:${s.backgroundColor};">`,
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${s.backgroundColor};">`,
        `<tr><td align="center" style="padding:24px 12px;">`,
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:${s.maxWidthPx}px;background-color:${s.contentBackgroundColor};color:${s.textColor};">`,
        bodyRowsHtml,
        `</table></td></tr></table></body></html>`,
    ].join("");
};

/**
 * @param {{ version: { subject_template: string, designer_schema: object, variable_schema: object },
 *           layout: { designer_schema: object } | null,
 *           data: object,
 *           mode?: "send"|"preview",
 *           maxHtmlBytes?: number }} input
 * @returns {{ subject: string, html: string, text: string, warnings: string[] }}
 * @throws {TemplateRenderError} in "send" mode when a required variable is missing/mistyped (spec §21) or content exceeds maxHtmlBytes.
 */
const renderTemplate = ({ version, layout, data, mode = "preview", maxHtmlBytes }) => {
    const warnings = [];
    const variableCheck = validateVariableData(version.variable_schema, data, { mode: mode === "send" ? "strict" : "warn" });
    if (mode === "send" && !variableCheck.ok) {
        throw new TemplateRenderError("template variable validation failed", variableCheck.errors);
    }
    for (const warning of variableCheck.warnings) warnings.push(`${warning.path}: ${warning.message}`);

    const subjectResult = compileString(version.subject_template || "", data, { escape: false });
    for (const path of subjectResult.missing) warnings.push(`subject: variable "${path}" was not provided`);

    const headerBlocks = layout?.designer_schema?.header || [];
    const footerBlocks = layout?.designer_schema?.footer || [];
    const bodyBlocks = version.designer_schema?.blocks || [];

    const renderAll = (blocks) => blocks.map((block) => renderBlock(block, data, warnings));
    const headerRendered = renderAll(headerBlocks);
    const bodyRendered = renderAll(bodyBlocks);
    const footerRendered = renderAll(footerBlocks);

    const bodyRowsHtml = [...headerRendered, ...bodyRendered, ...footerRendered].map((r) => r.html).join("");
    const html = wrapHtml(bodyRowsHtml, layout?.designer_schema?.styles);
    const text = [...headerRendered, ...bodyRendered, ...footerRendered]
        .map((r) => r.text)
        .join("")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    if (maxHtmlBytes && Buffer.byteLength(html, "utf8") > maxHtmlBytes) {
        if (mode === "send") throw new TemplateRenderError("rendered HTML exceeds the configured size limit", [{ path: "html", message: `exceeds ${maxHtmlBytes} bytes` }]);
        warnings.push(`rendered HTML exceeds ${maxHtmlBytes} bytes`);
    }

    return { subject: subjectResult.text.trim(), html, text, warnings };
};

module.exports = { renderTemplate, TemplateRenderError, wrapHtml };
