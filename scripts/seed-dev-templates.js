// Dev-only convenience: creates two minimal, published example templates --
// a PLATFORM default ("payment_received") and a TENANT override for the
// given tenant/org, plus a simple TENANT layout -- so local manual
// verification (docs/phase-7-template-backend.md "Manual verification")
// doesn't require hand-crafting curl calls first. Deliberately does NOT seed
// "dozens of production templates" (spec §46). NEVER run this in
// production -- it refuses to run unless NODE_ENV is "development" or "test".
//
// Usage: node scripts/seed-dev-templates.js [tenantId] [organizationId]
const { loadEnv } = require("../src/config/env");
const { createLogger } = require("../src/logging/logger");
const { createDatabase } = require("../src/db");
const { createRepositories } = require("../src/repositories");
const { createTemplateService } = require("../src/services/template.service");
const { createLayoutService } = require("../src/services/layout.service");

const main = async () => {
    const env = loadEnv();
    if (env.NODE_ENV === "production") {
        console.error("Refusing to run scripts/seed-dev-templates.js with NODE_ENV=production.");
        process.exit(1);
    }

    const tenantId = process.argv[2] || "1";
    const organizationId = process.argv[3] || "1";
    const logger = createLogger({ level: env.LOG_LEVEL, service: "seed-dev-templates" });
    const db = createDatabase({ env, logger });
    const repositories = createRepositories();
    const templateService = createTemplateService({ env, logger, db, repositories });
    const layoutService = createLayoutService({ logger, db, repositories });

    const platformScope = { tenantId: null, organizationId: null, userId: null, actorType: "SYSTEM" };
    const tenantScope = { tenantId, organizationId: null, userId: null, actorType: "SYSTEM" };
    const orgScope = { tenantId, organizationId, userId: null, actorType: "SYSTEM" };

    try {
        const layout = await layoutService.create({
            scope: tenantScope,
            body: {
                scope_type: "TENANT",
                layout_code: "default_layout",
                name: "Default layout",
                designer_schema: {
                    version: 1,
                    styles: { maxWidthPx: 600, backgroundColor: "#f4f4f5", contentBackgroundColor: "#ffffff", textColor: "#111111" },
                    header: [{ id: "logo", type: "logo", props: { src: "https://via.placeholder.com/120x40", alt: "Triostack", width: 120 } }],
                    footer: [{ id: "footer", type: "footer", props: { text: "You are receiving this email because you have an account with us." } }],
                },
            },
        });
        console.log(`Created layout ${layout.id} (${layout.layout_code})`);

        const platform = await templateService.create({ scope: platformScope, body: { scope_type: "PLATFORM", template_code: "payment_received", name: "Payment received", category: "billing", event_code: "payment.received" } });
        await templateService.updateVersion({
            id: platform.template.id,
            versionId: platform.draft_version.id,
            scope: platformScope,
            body: {
                subject_template: "Payment received: {{invoice.number}}",
                designer_schema: {
                    version: 1,
                    blocks: [
                        { id: "h1", type: "heading", props: { text: "Thanks, {{customer.name}}!", level: 2, align: "left" } },
                        { id: "t1", type: "text", props: { text: "We received your payment of {{invoice.amount}} for invoice {{invoice.number}}.", align: "left" } },
                        { id: "btn1", type: "button", props: { text: "View invoice", href: "{{invoice.link}}", align: "left" } },
                    ],
                },
                variable_schema: {
                    type: "object",
                    required: ["customer.name", "invoice.number", "invoice.amount"],
                    properties: { "customer.name": { type: "string" }, "invoice.number": { type: "string" }, "invoice.amount": { type: "currency" }, "invoice.link": { type: "url" } },
                },
                sample_data: { customer: { name: "Sample Customer" }, invoice: { number: "INV-1001", amount: 199.99, link: "https://example.com/invoices/1001" } },
            },
        });
        await templateService.publish({ id: platform.template.id, scope: platformScope });
        console.log(`Published PLATFORM template "payment_received" (${platform.template.id})`);

        const testTemplate = await templateService.create({ scope: tenantScope, body: { scope_type: "TENANT", template_code: "test_template", name: "Test template", category: "test" } });
        await templateService.updateVersion({
            id: testTemplate.template.id,
            versionId: testTemplate.draft_version.id,
            scope: tenantScope,
            body: {
                subject_template: "Test email {{run_id}}",
                designer_schema: { version: 1, blocks: [{ id: "t1", type: "text", props: { text: "This is a test send. Run id: {{run_id}}", align: "left" } }] },
                variable_schema: { type: "object", required: ["run_id"], properties: { run_id: { type: "string" } } },
                sample_data: { run_id: "local-dev" },
                layout_id: layout.id,
            },
        });
        await templateService.publish({ id: testTemplate.template.id, scope: tenantScope });
        console.log(`Published TENANT template "test_template" (${testTemplate.template.id}) for tenant ${tenantId}`);

        // Demonstrates the ORGANIZATION-scope override level: shadows the
        // PLATFORM default above for this one organization only.
        const orgOverride = await templateService.create({ scope: orgScope, body: { scope_type: "ORGANIZATION", template_code: "payment_received", name: "Payment received (org override)", category: "billing", event_code: "payment.received" } });
        await templateService.updateVersion({
            id: orgOverride.template.id,
            versionId: orgOverride.draft_version.id,
            scope: orgScope,
            body: {
                subject_template: "[Org {{organizationId}}] Payment received: {{invoice.number}}".replace("{{organizationId}}", organizationId),
                designer_schema: { version: 1, blocks: [{ id: "t1", type: "text", props: { text: "Org-specific payment confirmation for {{customer.name}}." } }] },
                variable_schema: { type: "object", required: ["customer.name", "invoice.number"], properties: { "customer.name": { type: "string" }, "invoice.number": { type: "string" } } },
            },
        });
        await templateService.publish({ id: orgOverride.template.id, scope: orgScope });
        console.log(`Published ORGANIZATION override "payment_received" (${orgOverride.template.id}) for tenant ${tenantId} org ${organizationId}`);
    } finally {
        await db.close();
    }
};

main().catch((error) => {
    console.error("seed-dev-templates failed:", error.message);
    process.exit(1);
});
