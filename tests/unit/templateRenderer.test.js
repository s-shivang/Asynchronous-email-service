const test = require("node:test");
const assert = require("node:assert/strict");
const { renderTemplate, TemplateRenderError } = require("../../src/templates/templateRenderer");

const template = {
    subject_template: "Payment received {{invoice.number}}",
    html_template: "<h2>Thanks {{customer.name}}</h2><p>Amount: {{invoice.amount}}</p>",
    text_template: "Thanks {{customer.name}} - Amount: {{invoice.amount}}",
    variable_schema: {
        type: "object",
        required: ["customer.name", "invoice.number"],
        properties: {
            "customer.name": { type: "string" },
            "invoice.number": { type: "string" },
            "invoice.amount": { type: "currency" },
        },
    },
};

test("templateRenderer: renders subject/html/text deterministically and escapes HTML variables", () => {
    const data = { customer: { name: "<script>alert(1)</script>Rahul" }, invoice: { number: "INV-1", amount: 199 } };
    const a = renderTemplate({ template, data, mode: "preview" });
    const b = renderTemplate({ template, data, mode: "preview" });
    assert.deepEqual(a, b);
    assert.equal(a.subject, "Payment received INV-1");
    assert.ok(a.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;Rahul"));
    assert.ok(!a.html.includes("<script>"));
    assert.ok(a.text.includes("Amount: 199"));
});

test("templateRenderer: preview mode never throws on missing required variable -- surfaces warning", () => {
    const result = renderTemplate({ template, data: { customer: { name: "Rahul" } }, mode: "preview" });
    assert.ok(result.warnings.some((w) => w.includes("invoice.number")));
});

test("templateRenderer: send mode throws TemplateRenderError on missing required variable", () => {
    assert.throws(() => renderTemplate({ template, data: { customer: { name: "Rahul" } }, mode: "send" }), TemplateRenderError);
});

test("templateRenderer: same renderer function serves both preview and send", () => {
    const moduleExports = require("../../src/templates/templateRenderer");
    assert.equal(typeof moduleExports.renderTemplate, "function");
    const renderFunctions = Object.values(moduleExports).filter((v) => typeof v === "function" && v.name.toLowerCase().includes("render") && !/error/i.test(v.name));
    assert.equal(renderFunctions.length, 1);
});

test("templateRenderer: oversized HTML rejected in send mode, warned in preview mode", () => {
    const data = { customer: { name: "Rahul" }, invoice: { number: "INV-1", amount: 1 } };
    const preview = renderTemplate({ template, data, mode: "preview", maxHtmlBytes: 10 });
    assert.ok(preview.warnings.some((w) => w.includes("exceeds")));
    assert.throws(() => renderTemplate({ template, data, mode: "send", maxHtmlBytes: 10 }), TemplateRenderError);
});
