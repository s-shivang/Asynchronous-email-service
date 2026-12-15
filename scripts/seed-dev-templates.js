// Dev-only convenience: seeds minimal example templates (a TENANT-level shared
// template "payment_received" and an ORGANIZATION override) for local testing.
// Refuses to run in production.
//
// Usage: node scripts/seed-dev-templates.js [tenantId] [organizationId]
const { loadEnv } = require("../src/config/env");
const { createLogger } = require("../src/logging/logger");
const { createDatabase } = require("../src/db");
const { createRepositories } = require("../src/repositories");
const { createTemplateService } = require("../src/services/template.service");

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

    const tenantScope = { tenantId, organizationId, userId: null, actorType: "SYSTEM" };

    try {
        const shared = await templateService.create({
            scope: tenantScope,
            body: {
                scope_type: "TENANT",
                template_code: "payment_received",
                name: "Payment received",
                category: "billing",
                event_code: "payment.received",
                subject_template: "Payment received for order {{orderId}}",
                html_template: "<h2>Thanks, {{customerName}}!</h2><p>We received your payment for order <strong>{{orderId}}</strong>.</p>",
                text_template: "Thanks, {{customerName}}! We received your payment for order {{orderId}}.",
                variable_schema: {
                    type: "object",
                    required: ["customerName", "orderId"],
                    properties: {
                        customerName: { type: "string" },
                        orderId: { type: "string" },
                    },
                },
                sample_data: { customerName: "Alice", orderId: "ORD-1001" },
            },
        });
        console.log(`Created TENANT template "payment_received" (${shared.id}) for tenant ${tenantId}`);

        const testTemplate = await templateService.create({
            scope: tenantScope,
            body: {
                scope_type: "ORGANIZATION",
                template_code: "test_template",
                name: "Test template",
                category: "test",
                subject_template: "Test email {{runId}}",
                html_template: "<p>This is a test send. Run id: {{runId}}</p>",
                text_template: "This is a test send. Run id: {{runId}}",
                variable_schema: { type: "object", required: ["runId"], properties: { runId: { type: "string" } } },
                sample_data: { runId: "local-dev" },
            },
        });
        console.log(`Created ORGANIZATION template "test_template" (${testTemplate.id}) for tenant ${tenantId} org ${organizationId}`);
    } finally {
        await db.close();
    }
};

main().catch((error) => {
    console.error("seed-dev-templates failed:", error.message);
    process.exit(1);
});
