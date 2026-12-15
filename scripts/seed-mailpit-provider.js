// Dev-only convenience: creates a Mailpit SMTP provider config + a default
// sender identity for a known test tenant/org, so local manual verification
// (docs/phase-4-smtp-provider.md "Manual verification") doesn't require
// hand-crafting curl calls first. NEVER run this in production -- it
// refuses to run unless NODE_ENV is "development" or "test".
//
// Usage: node scripts/seed-mailpit-provider.js [tenantId] [organizationId]
const { loadEnv } = require("../src/config/env");
const { createLogger } = require("../src/logging/logger");
const { createDatabase } = require("../src/db");
const { createRepositories } = require("../src/repositories");
const { createProviderConfigService } = require("../src/services/providerConfig.service");
const { createSenderIdentityService } = require("../src/services/senderIdentity.service");
const { createProviderRegistry } = require("../src/providers/provider.registry");
const { createTransportCache } = require("../src/providers/smtp/smtp.transportFactory");

const main = async () => {
    const env = loadEnv();
    if (env.NODE_ENV === "production") {
        console.error("Refusing to run scripts/seed-mailpit-provider.js with NODE_ENV=production.");
        process.exit(1);
    }

    const tenantId = process.argv[2] || "1";
    const organizationId = process.argv[3] || "1";
    const logger = createLogger({ level: env.LOG_LEVEL, service: "seed-mailpit-provider" });
    const db = createDatabase({ env, logger });
    const repositories = createRepositories();
    const transportCache = createTransportCache();
    const providerRegistry = createProviderRegistry({ transportCache });
    const providerConfigService = createProviderConfigService({ env, logger, db, repositories, providerRegistry, transportCache });
    const senderIdentityService = createSenderIdentityService({ logger, db, repositories });

    const scope = { tenantId, organizationId, userId: null, actorType: "SYSTEM" };

    try {
        const provider = await providerConfigService.create({
            scope,
            body: {
                provider_code: "smtp",
                display_name: "Mailpit (local dev)",
                config: { host: "127.0.0.1", port: 1025, secure: false },
                priority: 100,
                active: true,
                is_default: true,
            },
        });
        console.log(`Created provider config ${provider.id} for tenant ${tenantId} organization ${organizationId}`);

        const sender = await senderIdentityService.create({
            scope,
            body: {
                provider_config_id: provider.id,
                display_name: "Dev Sender",
                email_address: "dev-sender@example.com",
                active: true,
                is_default: true,
            },
        });
        console.log(`Created sender identity ${sender.id} (${sender.email_address})`);

        const testResult = await providerConfigService.testConnection({ id: provider.id, tenantId, organizationId });
        console.log("Connection test:", testResult.status);
    } finally {
        await db.close();
    }
};

main().catch((error) => {
    console.error("seed-mailpit-provider failed:", error.message);
    process.exit(1);
});
