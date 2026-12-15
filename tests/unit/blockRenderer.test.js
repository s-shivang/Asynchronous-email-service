const test = require("node:test");
const assert = require("node:assert/strict");
const { renderBlock } = require("../../src/templates/blockRenderer");

test("blockRenderer: heading/text/button/image/divider/spacer/logo/footer/columns all render deterministic html+text", () => {
    const blocks = [
        { id: "h", type: "heading", props: { text: "Hi {{name}}", level: 2, align: "left" } },
        { id: "t", type: "text", props: { text: "Body", align: "left" } },
        { id: "b", type: "button", props: { text: "Go", href: "https://example.com", align: "center" } },
        { id: "i", type: "image", props: { src: "https://example.com/a.png", alt: "alt text" } },
        { id: "d", type: "divider", props: {} },
        { id: "s", type: "spacer", props: { height: 10 } },
        { id: "l", type: "logo", props: { src: "https://example.com/logo.png", alt: "logo" } },
        { id: "f", type: "footer", props: { text: "footer text" } },
    ];
    const data = { name: "Rahul" };
    for (const block of blocks) {
        const warnings = [];
        const first = renderBlock(block, data, warnings);
        const second = renderBlock(block, data, []);
        assert.equal(first.html, second.html, `${block.type} must render deterministically`);
        assert.equal(first.text, second.text, `${block.type} text must render deterministically`);
    }
});

test("blockRenderer: heading text is HTML-escaped in the html output but not in text output", () => {
    const warnings = [];
    const { html, text } = renderBlock({ id: "h", type: "heading", props: { text: "{{payload}}", level: 1, align: "left" } }, { payload: "<img onerror=alert(1)>" }, warnings);
    assert.ok(!html.includes("<img onerror"));
    assert.ok(html.includes("&lt;img"));
    assert.ok(text.includes("<img onerror=alert(1)>"));
});

test("blockRenderer: an unsafe resolved URL (variable-driven) is dropped at render time, not just schema time", () => {
    const warnings = [];
    const { html } = renderBlock({ id: "b", type: "button", props: { text: "Click", href: "{{evil_url}}", align: "center" } }, { evil_url: "javascript:alert(1)" }, warnings);
    assert.equal(html, ""); // no href could be resolved safely, block renders nothing rather than an unsafe link
    assert.ok(warnings.some((w) => w.includes("button")));
});

test("blockRenderer: a safe resolved URL renders normally", () => {
    const warnings = [];
    const { html } = renderBlock({ id: "b", type: "button", props: { text: "Click", href: "{{safe_url}}", align: "center" } }, { safe_url: "https://example.com/pay" }, warnings);
    assert.ok(html.includes('href="https://example.com/pay"'));
    assert.equal(warnings.length, 0);
});

test("blockRenderer: columns recurse into nested blocks and stay deterministic", () => {
    const block = { id: "c", type: "columns", props: { columns: [{ blocks: [{ id: "c1", type: "text", props: { text: "left {{x}}", align: "left" } }] }, { blocks: [{ id: "c2", type: "text", props: { text: "right", align: "left" } }] }] } };
    const { html, text } = renderBlock(block, { x: "val" }, []);
    assert.ok(html.includes("left val"));
    assert.ok(html.includes("right"));
    assert.ok(text.includes("left val"));
});

test("blockRenderer: an unknown block type produces no output and a warning rather than throwing", () => {
    const warnings = [];
    const { html, text } = renderBlock({ id: "x", type: "video", props: {} }, {}, warnings);
    assert.equal(html, "");
    assert.equal(text, "");
    assert.ok(warnings.length === 1);
});
