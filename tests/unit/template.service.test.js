const test = require("node:test");
const assert = require("node:assert/strict");
const { createTemplateService } = require("../../src/services/template.service");

const logger = { info: () => {}, warn: () => {}, error: () => {} };
const env = { EMAIL_RENDER_MAX_HTML_BYTES: 50000 };
const SCOPE = { tenantId: "1", organizationId: "10", userId: "99", actorType: "ADMIN" };

const sampleRow = (overrides = {}) => ({
    id: "5",
    scope_type: "ORGANIZATION",
    tenant_id: "1",
    organization_id: "10",
    template_code: "welcome_email",
    name: "Welcome",
    description: null,
    category: "TRANSACTIONAL",
    event_code: null,
    subject_template: "Welcome {{name}}",
    html_template: "<p>Hello {{name}}</p>",
    text_template: "Hello {{name}}",
    variable_schema: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
    sample_data: { name: "Asha" },
    active: true,
    created_by_user_id: "99",
    updated_by_user_id: "99",
    created_at: new Date(),
    updated_at: new Date(),
    archived_at: null,
    ...overrides,
});

test("template.service create & update store content directly on email_templates and enforce html/text presence", async () => {
    const existing = sampleRow({ html_template: "<p>Hi</p>", text_template: null });
    const svc = createTemplateService({
        env,
        logger,
        db: {},
        repositories: {
            templates: {
                insert: async (_db, row) => sampleRow({ template_code: row.templateCode, subject_template: row.subjectTemplate }),
                findByIdInScope: async () => existing,
                updateInScope: async (_db, patch) => ({ ...existing, subject_template: patch.subjectTemplate || existing.subject_template }),
            },
            bulkJobs: {},
        },
    });

    const created = await svc.create({
        scope: SCOPE,
        body: { scope_type: "ORGANIZATION", template_code: "welcome_email", name: "Welcome", subject_template: "Hi {{name}}", html_template: "<p>Hi</p>" },
    });
    assert.equal(created.template_code, "welcome_email");

    await assert.rejects(
        () => svc.update({ id: "5", scope: SCOPE, body: { html_template: null } }),
        (err) => err.statusCode === 400
    );
});

test("template.service remove blocks deletion (409) when active bulk jobs reference the template, otherwise deletes", async () => {
    let deleted = false;
    const svcBusy = createTemplateService({
        env,
        logger,
        db: {},
        repositories: {
            templates: { findByIdInScopeAny: async () => sampleRow(), deleteByIdInScope: async () => { deleted = true; return sampleRow(); } },
            bulkJobs: { countActiveByTemplateInScope: async () => 1 },
        },
    });
    await assert.rejects(() => svcBusy.remove({ id: "5", scope: SCOPE }), (err) => err.statusCode === 409);
    assert.equal(deleted, false);

    const svcFree = createTemplateService({
        env,
        logger,
        db: {},
        repositories: {
            templates: { findByIdInScopeAny: async () => sampleRow(), deleteByIdInScope: async () => { deleted = true; return sampleRow(); } },
            bulkJobs: { countActiveByTemplateInScope: async () => 0 },
        },
    });
    const out = await svcFree.remove({ id: "5", scope: SCOPE });
    assert.deepEqual(out, { id: "5", deleted: true });
    assert.equal(deleted, true);
});

test("template.service preview uses stored template and falls back to sample_data", async () => {
    const svc = createTemplateService({
        env,
        logger,
        db: {},
        repositories: {
            templates: { findByIdInScopeAny: async () => sampleRow() },
            bulkJobs: {},
        },
    });
    const res = await svc.preview({ id: "5", scope: SCOPE, body: {} });
    assert.equal(res.subject, "Welcome Asha");
    assert.equal(res.html, "<p>Hello Asha</p>");
});
