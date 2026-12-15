const { createRepositories } = require("../repositories");
const { createEmailAcceptanceService } = require("./emailAcceptance.service");
const { createEmailQueryService } = require("./emailQuery.service");
const { createEmailCancellationService } = require("./emailCancellation.service");
const { createDlqAdminService } = require("./dlqAdmin.service");
const { createTemplateService } = require("./template.service");
const { createLayoutService } = require("./layout.service");
const { createTemplateTestSendService } = require("./templateTestSend.service");
const { createOutboxAdminService } = require("./outboxAdmin.service");
const { createTenantRateLimitService } = require("./tenantRateLimit.service");
const { createBulkJobService } = require("./bulkJob.service");

/**
 * Wires the Phase 2+4+6+7+10 services over one db + repository set. Tests can override any piece.
 * @param {{ env: object, logger: object, db: object, repositories?: object, redisClient?: object|null }} deps
 *   redisClient  raw ioredis client (e.g. redis.client from createRedisConnection), used ONLY for
 *                the Phase 13 tenant admission rate limiter -- optional and best-effort (see
 *                tenantRateLimit.service.js); every other service here never touches Redis.
 */
const createEmailServices = ({ env, logger, db, repositories = createRepositories(), redisClient = null }) => {
    const tenantRateLimitService = createTenantRateLimitService({ env, logger, redisClient });
    return {
        acceptance: createEmailAcceptanceService({ env, logger, db, repositories, tenantRateLimitService }),
        query: createEmailQueryService({ env, db, repositories }),
        cancellation: createEmailCancellationService({ logger, db, repositories }),
        dlqAdmin: createDlqAdminService({ env, logger, db, repositories }),
        template: createTemplateService({ env, logger, db, repositories }),
        layout: createLayoutService({ logger, db, repositories }),
        templateTestSend: createTemplateTestSendService({ env, logger, db, repositories }),
        outboxAdmin: createOutboxAdminService({ env, logger, db, repositories }),
        bulkJob: createBulkJobService({ env, logger, db, repositories }),
    };
};

module.exports = { createEmailServices };
