const { createRepositories } = require("../repositories");
const { createEmailAcceptanceService } = require("./emailAcceptance.service");
const { createEmailQueryService } = require("./emailQuery.service");
const { createEmailCancellationService } = require("./emailCancellation.service");
const { createProviderConfigService } = require("./providerConfig.service");
const { createSenderIdentityService } = require("./senderIdentity.service");
const { createDlqAdminService } = require("./dlqAdmin.service");
const { createTemplateService } = require("./template.service");
const { createLayoutService } = require("./layout.service");
const { createTemplateTestSendService } = require("./templateTestSend.service");
const { createProviderRegistry } = require("../providers/provider.registry");
const { createTransportCache } = require("../providers/smtp/smtp.transportFactory");
const { createProviderWebhookRegistry } = require("../webhooks/providerWebhook.registry");
const { createWebhookIngestionService } = require("./webhookIngestion.service");
const { createSuppressionService } = require("./suppression.service");
const { createWebhookEventAdminService } = require("./webhookEventAdmin.service");
const { createOutboxAdminService } = require("./outboxAdmin.service");
const { createTenantRateLimitService } = require("./tenantRateLimit.service");
const { createAttachmentAdminService } = require("./attachmentAdmin.service");
const { createPlatformEmailAcceptanceService } = require("./platformEmailAcceptance.service");
const { createBulkJobService } = require("./bulkJob.service");

/**
 * Wires the Phase 2+4+6+7+10 services over one db + repository set. Tests can override any piece.
 * @param {{ env: object, logger: object, db: object, repositories?: object, redisClient?: object|null }} deps
 *   redisClient  raw ioredis client (e.g. redis.client from createRedisConnection), used ONLY for
 *                the Phase 13 tenant admission rate limiter -- optional and best-effort (see
 *                tenantRateLimit.service.js); every other service here never touches Redis.
 */
const createEmailServices = ({ env, logger, db, repositories = createRepositories(), redisClient = null }) => {
    // Phase 13 (SMTP host SSRF policy): env/logger enable the real
    // destination-policy check for the admin test-connection flow too (see
    // smtpDestinationPolicy.js).
    const transportCache = createTransportCache({ maxSize: env.EMAIL_PROVIDER_TRANSPORT_CACHE_SIZE, env, logger });
    const providerRegistry = createProviderRegistry({ transportCache, env, logger });
    const webhookRegistry = createProviderWebhookRegistry({ env });
    const suppression = createSuppressionService({ env, logger, db, repositories });
    const tenantRateLimitService = createTenantRateLimitService({ env, logger, redisClient });
    return {
        acceptance: createEmailAcceptanceService({ env, logger, db, repositories, suppressionService: suppression, tenantRateLimitService }),
        query: createEmailQueryService({ env, db, repositories }),
        cancellation: createEmailCancellationService({ logger, db, repositories }),
        providerConfig: createProviderConfigService({ env, logger, db, repositories, providerRegistry, transportCache }),
        senderIdentity: createSenderIdentityService({ logger, db, repositories }),
        dlqAdmin: createDlqAdminService({ env, logger, db, repositories }),
        template: createTemplateService({ env, logger, db, repositories }),
        layout: createLayoutService({ logger, db, repositories }),
        templateTestSend: createTemplateTestSendService({ env, logger, db, repositories }),
        webhookIngestion: createWebhookIngestionService({ env, logger, db, repositories, webhookRegistry }),
        suppression,
        webhookEventAdmin: createWebhookEventAdminService({ env, logger, db, repositories }),
        outboxAdmin: createOutboxAdminService({ env, logger, db, repositories }),
        attachmentAdmin: createAttachmentAdminService({ db, repositories }),
        platformAcceptance: createPlatformEmailAcceptanceService({ env, logger, db, repositories }),
        bulkJob: createBulkJobService({ env, logger, db, repositories }),
    };
};

module.exports = { createEmailServices };
