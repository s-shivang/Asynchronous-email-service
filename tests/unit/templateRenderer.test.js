const test = require("node:test");
const assert = require("node:assert/strict");
const { renderTemplate, TemplateRenderError } = require("../../src/templates/templateRenderer");

const version = {
    subject_template: "Payment received {{invoice.number}}",
    designer_schema: { version: 1, blocks: [{ id: "h", type: "heading", props: { text: "Thanks {{customer.name}}", level: 2, align: "left" } }, { id: "t", type: "text", props: { text: "Amount: {{invoice.amount}}", align: "left" } }] },
    variable_schema: { type: "object", required: ["customer.name", "invoice.number"], properties: { "customer.name": { type: "string" }, "invoice.number": { type: "string" }, "invoice.amount": { type: "currency" } } },
};

const layout = {
    designer_schema: { version: 1, styles: { maxWidthPx: 600 }, header: [{ id: "logo", type: "logo", props: { src: "https://example.com/logo.png", width: 100 } }], footer: [{ id: "f", type: "footer", props: { text: "© Acme" } }] },
};

test("templateRenderer: renders subject/html/text deterministically from version+layout+data", () => {
    const data = { customer: { name: "Rahul" }, invoice: { number: "INV-1", amount: 199 } };
    const a = renderTemplate({ version, layout, data, mode: "preview" });
    const b = renderTemplate({ version, layout, data, mode: "preview" });
    assert.deepEqual(a, b);
    assert.equal(a.subject, "Payment received INV-1");
    assert.ok(a.html.includes("Thanks Rahul"));
    assert.ok(a.html.includes("© Acme"));
    assert.ok(a.text.includes("Thanks Rahul"));
});

test("templateRenderer: preview mode never throws on a missing required variable -- it surfaces a warning", () => {
    const result = renderTemplate({ version, layout, data: { customer: { name: "Rahul" } }, mode: "preview" });
    assert.ok(result.warnings.some((w) => w.includes("invoice.number")));
});

test("templateRenderer: send mode throws TemplateRenderError on a missing required variable (never sends partial content)", () => {
    assert.throws(() => renderTemplate({ version, layout, data: { customer: { name: "Rahul" } }, mode: "send" }), TemplateRenderError);
});

test("templateRenderer: works with no layout at all (layout is optional)", () => {
    const result = renderTemplate({ version, layout: null, data: { customer: { name: "Rahul" }, invoice: { number: "INV-1" } }, mode: "preview" });
    assert.ok(result.html.includes("Thanks Rahul"));
});

test("templateRenderer: same renderer instance/function serves both preview and send -- no separate implementation exists", () => {
    // There is exactly one exported render function; preview/send differ only by the `mode` flag passed to it.
    const moduleExports = require("../../src/templates/templateRenderer");
    assert.equal(typeof moduleExports.renderTemplate, "function");
    const renderFunctions = Object.values(moduleExports).filter((v) => typeof v === "function" && v.name.toLowerCase().includes("render") && !/error/i.test(v.name));
    assert.equal(renderFunctions.length, 1);
});

test("templateRenderer: oversized HTML is rejected in send mode, only warned about in preview mode", () => {
    const data = { customer: { name: "Rahul" }, invoice: { number: "INV-1", amount: 1 } };
    const preview = renderTemplate({ version, layout, data, mode: "preview", maxHtmlBytes: 10 });
    assert.ok(preview.warnings.some((w) => w.includes("exceeds")));
    assert.throws(() => renderTemplate({ version, layout, data, mode: "send", maxHtmlBytes: 10 }), TemplateRenderError);
});
