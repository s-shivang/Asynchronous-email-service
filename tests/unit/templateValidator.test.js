const test = require("node:test");
const assert = require("node:assert/strict");
const { validateForPublish } = require("../../src/templates/templateValidator");

const validDraft = {
    subject_template: "Hello {{name}}",
    designer_schema: { version: 1, blocks: [{ id: "t", type: "text", props: { text: "Hi {{name}}", align: "left" } }] },
    variable_schema: { type: "object", required: [], properties: { name: { type: "string" } } },
    layout_id: null,
    sample_data: { name: "Rahul" },
};

const template = { scope_type: "TENANT", tenant_id: "1", organization_id: null };

test("templateValidator: a valid draft with no layout passes", () => {
    const result = validateForPublish({ draft: validDraft, layout: null, template });
    assert.equal(result.ok, true);
});

test("templateValidator: missing subject_template fails", () => {
    const result = validateForPublish({ draft: { ...validDraft, subject_template: "" }, layout: null, template });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("subject_template")));
});

test("templateValidator: malformed designer_schema fails", () => {
    const result = validateForPublish({ draft: { ...validDraft, designer_schema: { version: 1, blocks: [{ id: "x", type: "unknown-type", props: {} }] } }, layout: null, template });
    assert.equal(result.ok, false);
});

test("templateValidator: duplicate block ids fail", () => {
    const draft = { ...validDraft, designer_schema: { version: 1, blocks: [{ id: "a", type: "text", props: { text: "1" } }, { id: "a", type: "text", props: { text: "2" } }] } };
    const result = validateForPublish({ draft, layout: null, template });
    assert.equal(result.ok, false);
});

test("templateValidator: invalid variable_schema fails", () => {
    const result = validateForPublish({ draft: { ...validDraft, variable_schema: { type: "object", required: ["missing"], properties: {} } }, layout: null, template });
    assert.equal(result.ok, false);
});

test("templateValidator: layout_id set but layout not found fails", () => {
    const result = validateForPublish({ draft: { ...validDraft, layout_id: "99" }, layout: null, template });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("layout_id")));
});

test("templateValidator: a wrong-tenant-scoped layout is rejected (tenant template referencing another tenant's layout)", () => {
    const layout = { scope_type: "TENANT", tenant_id: "2", organization_id: null, designer_schema: { version: 1, styles: {}, header: [], footer: [] } };
    const result = validateForPublish({ draft: { ...validDraft, layout_id: "5" }, layout, template });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("scope")));
});

test("templateValidator: a same-tenant layout, or a PLATFORM layout, is accepted", () => {
    const tenantLayout = { scope_type: "TENANT", tenant_id: "1", organization_id: null, designer_schema: { version: 1, styles: {}, header: [], footer: [] } };
    const platformLayout = { scope_type: "PLATFORM", tenant_id: null, organization_id: null, designer_schema: { version: 1, styles: {}, header: [], footer: [] } };
    assert.equal(validateForPublish({ draft: { ...validDraft, layout_id: "5" }, layout: tenantLayout, template }).ok, true);
    assert.equal(validateForPublish({ draft: { ...validDraft, layout_id: "6" }, layout: platformLayout, template }).ok, true);
});
