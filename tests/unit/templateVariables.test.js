const test = require("node:test");
const assert = require("node:assert/strict");
const { validateVariableSchema, validateVariableData } = require("../../src/templates/templateVariables");

const schema = {
    type: "object",
    required: ["customer.name", "invoice.number"],
    properties: {
        "customer.name": { type: "string" },
        "invoice.number": { type: "string" },
        "invoice.amount": { type: "currency" },
        "invoice.due_date": { type: "date" },
        "invoice.link": { type: "url" },
        "paid": { type: "boolean" },
    },
};

test("templateVariables: a well-formed schema validates", () => {
    const result = validateVariableSchema(schema);
    assert.equal(result.ok, true);
});

test("templateVariables: required entries must have a matching properties[] entry", () => {
    const result = validateVariableSchema({ type: "object", required: ["missing.prop"], properties: {} });
    assert.equal(result.ok, false);
});

test("templateVariables: strict mode rejects a missing required variable", () => {
    const check = validateVariableData(schema, { customer: { name: "Rahul" } }, { mode: "strict" });
    assert.equal(check.ok, false);
    assert.ok(check.errors.some((e) => e.path === "invoice.number"));
});

test("templateVariables: warn mode reports the same condition as a warning, never blocks", () => {
    const check = validateVariableData(schema, { customer: { name: "Rahul" } }, { mode: "warn" });
    assert.equal(check.ok, true);
    assert.ok(check.warnings.some((w) => w.path === "invoice.number"));
});

test("templateVariables: every declared type is validated correctly", () => {
    const data = { customer: { name: "Rahul" }, invoice: { number: "INV-1", amount: 199.99, due_date: "2026-01-01", link: "https://example.com/inv" }, paid: true };
    const check = validateVariableData(schema, data, { mode: "strict" });
    assert.equal(check.ok, true);
});

test("templateVariables: a wrong-typed value is rejected in strict mode", () => {
    const data = { customer: { name: "Rahul" }, invoice: { number: "INV-1", amount: "not-a-currency" } };
    const check = validateVariableData(schema, data, { mode: "strict" });
    assert.equal(check.ok, false);
    assert.ok(check.errors.some((e) => e.path === "invoice.amount"));
});

test("templateVariables: unknown/extra data keys are always allowed, never rejected (spec: extra data is inert)", () => {
    const data = { customer: { name: "Rahul" }, invoice: { number: "INV-1" }, extra_field_not_in_schema: { anything: true } };
    const check = validateVariableData(schema, data, { mode: "strict" });
    assert.equal(check.ok, true);
});
