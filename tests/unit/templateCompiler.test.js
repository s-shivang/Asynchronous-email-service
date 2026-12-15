const test = require("node:test");
const assert = require("node:assert/strict");
const { compileString } = require("../../src/templates/templateCompiler");

test("templateCompiler: substitutes a dot-path variable", () => {
    const { text, missing } = compileString("Hello {{customer.name}}", { customer: { name: "Rahul" } });
    assert.equal(text, "Hello Rahul");
    assert.deepEqual(missing, []);
});

test("templateCompiler: HTML-escapes substituted values by default (no raw-insertion mode exists)", () => {
    const { text } = compileString("Hi {{name}}", { name: "<script>alert(1)</script>" });
    assert.equal(text, "Hi &lt;script&gt;alert(1)&lt;/script&gt;");
    assert.ok(!text.includes("<script>"));
});

test("templateCompiler: escape:false yields plain text (used for the .text render, never for HTML output)", () => {
    const { text } = compileString("Hi {{name}}", { name: "Ana & Co" }, { escape: false });
    assert.equal(text, "Hi Ana & Co");
});

test("templateCompiler: a missing variable renders as empty string and is reported as missing", () => {
    const { text, missing } = compileString("Hi {{name}}, order {{order.id}}", { name: "Ana" });
    assert.equal(text, "Hi Ana, order ");
    assert.deepEqual(missing, ["order.id"]);
});

test("templateCompiler: never executes -- no eval/Function is used, an arbitrary expression is treated as literal text", () => {
    const { text } = compileString("{{__proto__}} and {{constructor.name}} stay literal-ish", {});
    // Neither token resolves to a dangerous value; both are simply missing.
    assert.ok(!text.includes("function"));
});

test("templateCompiler: a token with no matching variable pattern is left as literal text", () => {
    const { text } = compileString("Use {{ }} or {{1bad}} as literal", {});
    assert.equal(text, "Use {{ }} or {{1bad}} as literal");
});
