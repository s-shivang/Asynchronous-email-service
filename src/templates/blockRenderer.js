// Converts one controlled designer block into email-client-friendly HTML
// (table-based layout, inline CSS -- spec §25: "do not optimize for
// web-browser-only CSS") plus a parallel plain-text fragment (spec §26).
// Deterministic: the same block + data always renders the same output.
const { compileString, escapeHtml } = require("./templateCompiler");
const { isSafeUrlLiteral } = require("./designerSchema");

/**
 * Resolve a prop that may be a literal safe URL or a {{variable}} token,
 * re-validating the RESOLVED value (spec §24) -- a variable's runtime value
 * is attacker-influenced data, so the scheme allow-list is enforced again
 * here, not just against the literal/template string at schema-validate time.
 * An unsafe resolved URL is dropped (never emitted), with a warning.
 */
const resolveSafeUrl = (rawValue, data, warnings, label) => {
    const { text } = compileString(rawValue, data, { escape: false });
    if (!isSafeUrlLiteral(text)) {
        warnings.push(`${label}: resolved URL was not https:/http:/mailto: and was omitted`);
        return null;
    }
    // Attribute-context escaping (quotes/ampersands), distinct from the
    // HTML-body escaping compileString applies to text content.
    return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
};

const ALIGN_TO_CSS = { left: "left", center: "center", right: "right" };

const renderHeading = (block, data) => {
    const { text } = compileString(block.props.text, data, { escape: true });
    const { text: plain } = compileString(block.props.text, data, { escape: false });
    const size = { 1: "28px", 2: "22px", 3: "18px" }[block.props.level] || "22px";
    const align = ALIGN_TO_CSS[block.props.align] || "left";
    return {
        html: `<tr><td style="padding:16px 24px 8px;text-align:${align};font-family:Arial,Helvetica,sans-serif;font-size:${size};font-weight:bold;color:#111111;">${text}</td></tr>`,
        text: `${plain}\n`,
    };
};

const renderText = (block, data) => {
    const { text } = compileString(block.props.text, data, { escape: true });
    const { text: plain } = compileString(block.props.text, data, { escape: false });
    const align = ALIGN_TO_CSS[block.props.align] || "left";
    const htmlText = text.replace(/\n/g, "<br/>");
    return {
        html: `<tr><td style="padding:8px 24px;text-align:${align};font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#333333;">${htmlText}</td></tr>`,
        text: `${plain}\n`,
    };
};

const renderImage = (block, data, warnings) => {
    const src = resolveSafeUrl(block.props.src, data, warnings, `image[${block.id}].src`);
    if (!src) return { html: "", text: "" };
    const alt = escapeHtml(compileString(block.props.alt || "", data, { escape: false }).text);
    const width = block.props.width ? ` width="${block.props.width}"` : "";
    const img = `<img src="${src}" alt="${alt}"${width} style="display:block;max-width:100%;border:0;" />`;
    const wrapped = block.props.href ? (() => {
        const href = resolveSafeUrl(block.props.href, data, warnings, `image[${block.id}].href`);
        return href ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${img}</a>` : img;
    })() : img;
    return { html: `<tr><td style="padding:8px 24px;text-align:center;">${wrapped}</td></tr>`, text: alt ? `[image: ${alt}]\n` : "" };
};

const renderButton = (block, data, warnings) => {
    const href = resolveSafeUrl(block.props.href, data, warnings, `button[${block.id}].href`);
    const { text } = compileString(block.props.text, data, { escape: true });
    const { text: plain } = compileString(block.props.text, data, { escape: false });
    if (!href) return { html: "", text: `${plain}\n` };
    const align = ALIGN_TO_CSS[block.props.align] || "center";
    const bg = block.props.color || "#2563eb";
    const fg = block.props.textColor || "#ffffff";
    return {
        html: `<tr><td style="padding:12px 24px;text-align:${align};"><a href="${href}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:10px 20px;background-color:${bg};color:${fg};font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:bold;text-decoration:none;border-radius:4px;">${text}</a></td></tr>`,
        text: `${plain}: ${href}\n`,
    };
};

const renderDivider = (block) => {
    const color = block.props.color || "#e5e7eb";
    return { html: `<tr><td style="padding:8px 24px;"><hr style="border:none;border-top:1px solid ${color};margin:0;" /></td></tr>`, text: "----------\n" };
};

const renderSpacer = (block) => ({ html: `<tr><td style="height:${block.props.height}px;line-height:${block.props.height}px;font-size:1px;">&nbsp;</td></tr>`, text: "\n" });

const renderLogo = (block, data, warnings) => renderImage({ id: block.id, props: { src: block.props.src, alt: block.props.alt, width: block.props.width, href: block.props.href } }, data, warnings);

const renderFooter = (block, data) => {
    const { text } = compileString(block.props.text, data, { escape: true });
    const { text: plain } = compileString(block.props.text, data, { escape: false });
    const align = ALIGN_TO_CSS[block.props.align] || "center";
    return {
        html: `<tr><td style="padding:16px 24px;text-align:${align};font-family:Arial,Helvetica,sans-serif;font-size:11px;line-height:1.5;color:#888888;">${text.replace(/\n/g, "<br/>")}</td></tr>`,
        text: `${plain}\n`,
    };
};

const renderColumns = (block, data, warnings) => {
    const cellWidth = Math.floor(100 / block.props.columns.length);
    const cells = block.props.columns
        .map((column) => {
            const rendered = column.blocks.map((child) => renderBlock(child, data, warnings));
            return `<td style="width:${cellWidth}%;vertical-align:top;padding:0 8px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rendered.map((r) => r.html).join("")}</table></td>`;
        })
        .join("");
    const text = block.props.columns.map((column) => column.blocks.map((child) => renderBlock(child, data, warnings).text).join("")).join(" | ");
    return { html: `<tr><td style="padding:8px 16px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${cells}</tr></table></td></tr>`, text: `${text}\n` };
};

const RENDERERS = {
    heading: renderHeading,
    text: renderText,
    image: renderImage,
    button: renderButton,
    divider: renderDivider,
    spacer: renderSpacer,
    columns: renderColumns,
    logo: renderLogo,
    footer: renderFooter,
};

/**
 * @param {object} block validated designer block
 * @param {object} data resolved variable data
 * @param {string[]} warnings mutated in place -- unsafe/dropped content is recorded here, never silently vanishes
 * @returns {{ html: string, text: string }}
 */
const renderBlock = (block, data, warnings) => {
    const renderer = RENDERERS[block.type];
    if (!renderer) {
        warnings.push(`unknown block type "${block.type}" (id=${block.id}) was skipped`);
        return { html: "", text: "" };
    }
    return renderer(block, data, warnings);
};

module.exports = { renderBlock, RENDERERS, resolveSafeUrl };
