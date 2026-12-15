const test = require("node:test");
const assert = require("node:assert/strict");
const { validateDesignerSchema, validateLayoutDesignerSchema, isSafeColor } = require("../../src/templates/designerSchema");

const block = (id, type, props) => ({ id, type, props });

test("designerSchema: a well-formed block tree is accepted", () => {
    const result = validateDesignerSchema({
        version: 1,
        blocks: [
            block("h1", "heading", { text: "Hello {{customer.name}}" }),
            block("t1", "text", { text: "Body text" }),
            block("btn1", "button", { text: "Pay now", href: "https://example.com/pay" }),
            block("div1", "divider", {}),
            block("sp1", "spacer", { height: 12 }),
            block("img1", "image", { src: "https://example.com/a.png" }),
            block("logo1", "logo", { src: "https://example.com/logo.png" }),
            block("foot1", "footer", { text: "© Acme" }),
            block("col1", "columns", { columns: [{ blocks: [block("c1", "text", { text: "left" })] }, { blocks: [block("c2", "text", { text: "right" })] }] }),
        ],
    });
    assert.equal(result.ok, true);
});

test("designerSchema: unknown block type is rejected", () => {
    const result = validateDesignerSchema({ version: 1, blocks: [block("x1", "video", { src: "https://example.com/v.mp4" })] });
    assert.equal(result.ok, false);
});

test("designerSchema: duplicate block ids anywhere in the tree (including nested columns) are rejected", () => {
    const result = validateDesignerSchema({
        version: 1,
        blocks: [block("dup", "text", { text: "a" }), block("col", "columns", { columns: [{ blocks: [block("dup", "text", { text: "b" })] }] })],
    });
    assert.equal(result.ok, false);
    assert.ok(result.errors[0].includes("dup"));
});

test("designerSchema: javascript: and data: URLs are rejected for image/button/logo hrefs", () => {
    for (const url of ["javascript:alert(1)", "data:text/html,<script>1</script>", "ftp://example.com/x"]) {
        const result = validateDesignerSchema({ version: 1, blocks: [block("b1", "button", { text: "Click", href: url })] });
        assert.equal(result.ok, false, url);
    }
});

test("designerSchema: https/http/mailto and a bare {{variable}} href are all accepted at schema time", () => {
    for (const url of ["https://example.com", "http://example.com", "mailto:a@b.com", "{{cta_url}}"]) {
        const result = validateDesignerSchema({ version: 1, blocks: [block("b1", "button", { text: "Click", href: url })] });
        assert.equal(result.ok, true, url);
    }
});

test("designerSchema: a block cannot carry raw HTML props -- only the fixed, typed prop set per block type is accepted", () => {
    const result = validateDesignerSchema({ version: 1, blocks: [{ id: "h1", type: "heading", props: { text: "hi", html: "<script>1</script>" } }] });
    assert.equal(result.ok, false);
});

test("layout designerSchema: header/footer accept only the restricted block subset (no columns/buttons)", () => {
    const ok = validateLayoutDesignerSchema({ version: 1, styles: {}, header: [block("logo", "logo", { src: "https://example.com/l.png" })], footer: [block("f", "footer", { text: "footer" })] });
    assert.equal(ok.ok, true);
    const rejected = validateLayoutDesignerSchema({ version: 1, styles: {}, header: [block("b", "button", { text: "x", href: "https://example.com" })], footer: [] });
    assert.equal(rejected.ok, false);
});

// Phase 13 fix: color fields (button color/textColor, divider color, layout
// backgroundColor/contentBackgroundColor/textColor) were previously
// `z.string().max(30)` -- an unvalidated string inserted directly into an
// HTML style="..." attribute. A value containing a double-quote could break
// out of the attribute and inject arbitrary markup/attributes.
test("designerSchema: a color value that attempts to break out of the style attribute is rejected", () => {
    const injection = 'red";x="y';
    const result = validateDesignerSchema({ version: 1, blocks: [block("btn1", "button", { text: "Pay", href: "https://example.com", color: injection })] });
    assert.equal(result.ok, false);
});

test("designerSchema: legitimate hex/rgb/rgba/named colors are accepted for button and divider props", () => {
    for (const color of ["#fff", "#ffffff", "#A1B2C3", "rgb(1, 2, 3)", "rgba(1, 2, 3, 0.5)", "red", "Transparent"]) {
        assert.equal(isSafeColor(color), true, color);
        const buttonResult = validateDesignerSchema({ version: 1, blocks: [block("btn1", "button", { text: "Pay", href: "https://example.com", color, textColor: color })] });
        assert.equal(buttonResult.ok, true, color);
        const dividerResult = validateDesignerSchema({ version: 1, blocks: [block("div1", "divider", { color })] });
        assert.equal(dividerResult.ok, true, color);
    }
});

test("designerSchema: arbitrary CSS keywords/expressions/urls are rejected as colors", () => {
    for (const value of ["url(javascript:alert(1))", "expression(alert(1))", "var(--x)", "not-a-color", "#gggggg", "rgb(1,2)"]) {
        assert.equal(isSafeColor(value), false, value);
    }
});

test("layout designerSchema: styles.backgroundColor/contentBackgroundColor/textColor reject injection attempts too", () => {
    const rejected = validateLayoutDesignerSchema({ version: 1, styles: { backgroundColor: '"><script>1</script>' }, header: [], footer: [] });
    assert.equal(rejected.ok, false);
});
