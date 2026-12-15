// Strict, fail-fast environment validation. Every process role loads its
// configuration through loadEnv() exactly once; nothing else reads
// process.env directly. Values are validated with zod and returned as a
// frozen object. Validation errors list the offending variable names and
// rules only -- never the supplied values, so a mistyped secret is not
// echoed into a crash log.
const path = require("path");
const dotenv = require("dotenv");
const { z } = require("zod");

const PROCESS_ROLES = Object.freeze(["email-api", "email-outbox", "email-worker", "email-reconciliation", "email-webhook-processor", "email-bulk-worker"]);
const LOG_LEVELS = Object.freeze(["debug", "info", "warn", "error"]);
const NODE_ENVS = Object.freeze(["development", "test", "production"]);

const oneOf = (values) =>
    z.enum(values, {
        errorMap: () => ({ message: `must be one of: ${values.join(", ")}` }),
    });

// Treat "" like "not set" so a blank line in .env falls back to the default.
const blankToUndefined = (value) => (value === "" ? undefined : value);

const intVar = (fallback, { min, max }) =>
    z.preprocess(
        blankToUndefined,
        z.coerce
            .number({ invalid_type_error: "must be an integer" })
            .int("must be an integer")
            .min(min, `must be >= ${min}`)
            .max(max, `must be <= ${max}`)
            .default(fallback)
    );

const urlVar = (protocols, label) =>
    z
        .string()
        .min(1, `${label} is required`)
        .refine((value) => {
            try {
                const url = new URL(value);
                return protocols.includes(url.protocol);
            } catch {
                return false;
            }
        }, `${label} must be a valid ${protocols.map((p) => p.replace(":", "")).join("/")} URL`);

const tokenVar = z.string().min(16, "must be at least 16 characters");

// z.coerce.boolean() is a known footgun here: Boolean("false") is true, so
// it would silently treat EMAIL_TENANT_RATE_LIMIT_ENABLED=false as enabled.
// This only accepts the literal strings "true"/"false" (case-insensitive).
const boolVar = (fallback) =>
    z.preprocess(blankToUndefined, z.union([z.boolean(), z.enum(["true", "false", "TRUE", "FALSE"]).transform((v) => v.toLowerCase() === "true")]).default(fallback));

const schema = z.object({
    // Service
    NODE_ENV: z.preprocess(blankToUndefined, oneOf(NODE_ENVS).default("development")),
    SERVICE_NAME: z.preprocess(blankToUndefined, z.string().min(1).default("asynchronous-email-service")),
    // 0 = ephemeral port (tests, ad-hoc probes); production uses 9120.
    PORT: intVar(9120, { min: 0, max: 65535 }),
    PROCESS_ROLE: z.preprocess(blankToUndefined, oneOf(PROCESS_ROLES).default("email-api")),
    LOG_LEVEL: z.preprocess(blankToUndefined, oneOf(LOG_LEVELS).default("info")),

    // PostgreSQL (authoritative store)
    DATABASE_URL: urlVar(["postgres:", "postgresql:"], "DATABASE_URL"),
    DATABASE_POOL_MAX: intVar(10, { min: 1, max: 200 }),
    DATABASE_CONNECT_TIMEOUT_MS: intVar(5000, { min: 100, max: 60000 }),

    // Redis / BullMQ (execution only, never the source of truth)
    REDIS_URL: urlVar(["redis:", "rediss:"], "REDIS_URL"),
    REDIS_KEY_PREFIX: z.preprocess(
        blankToUndefined,
        z
            .string()
            .regex(/^[A-Za-z0-9:_-]+$/, "may contain letters, digits, ':', '_' and '-' only")
            .default("triostack:email")
    ),

    // Internal service authentication (constant-time compared, never logged)
    INTERNAL_SERVICE_TOKEN: tokenVar,
    INTERNAL_SERVICE_TOKEN_NOTIFICATION: z.preprocess(blankToUndefined, tokenVar.optional()),
    // Phase 15 (Workstream 2, Platform/System Email): identity-service's own
    // token, distinct from bff's and notification-service's -- it is granted
    // exactly ONE operation (POST /internal/platform/emails), never
    // provider/template/DLQ/outbox/tenant-send/suppression access.
    INTERNAL_SERVICE_TOKEN_IDENTITY: z.preprocess(blankToUndefined, tokenVar.optional()),

    // AES-256-GCM key for provider credentials at rest (used from Phase 4).
    // Still required even under the multi-key keyring below: it is the
    // implicit "default"-id key that every pre-rotation (v1 envelope) row
    // was encrypted with, so it must keep validating on its own.
    SECRET_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, "must be 64 hex characters (32 bytes)"),
    // Workstream 3 (key rotation), both optional and both-or-neither (see
    // superRefine below): a JSON object of keyId -> 64-hex-char key, plus
    // which one of those ids new writes should use. See
    // src/security/encryptionKeyring.js for the full contract. Never put a
    // real production keyring casually into checked-in configuration --
    // this is deployment-specific secret material like SECRET_ENCRYPTION_KEY
    // itself, just structured as a set instead of one value.
    SECRET_ENCRYPTION_KEYS: z.preprocess(blankToUndefined, z.string().optional()),
    SECRET_ENCRYPTION_ACTIVE_KEY_ID: z.preprocess(blankToUndefined, z.string().optional()),

    // HTTP hardening
    HTTP_BODY_LIMIT: z.preprocess(blankToUndefined, z.string().regex(/^\d+(kb|mb)$/i, "must look like 512kb or 1mb").default("1mb")),
    HTTP_REQUEST_TIMEOUT_MS: intVar(30000, { min: 1000, max: 600000 }),
    SHUTDOWN_TIMEOUT_MS: intVar(15000, { min: 1000, max: 120000 }),
    READINESS_CHECK_TIMEOUT_MS: intVar(2000, { min: 100, max: 30000 }),
    STARTUP_DEPENDENCY_TIMEOUT_MS: intVar(5000, { min: 100, max: 60000 }),

    // Send API limits (Phase 2)
    EMAIL_MAX_RECIPIENTS_PER_MESSAGE: intVar(50, { min: 1, max: 500 }),
    EMAIL_MAX_TEMPLATE_DATA_BYTES: intVar(65536, { min: 1024, max: 1048576 }),
    EMAIL_MAX_RAW_BODY_BYTES: intVar(524288, { min: 1024, max: 5242880 }),
    // Callers (token identities) allowed to submit RAW subject/body instead of
    // a template reference. Comma-separated; empty disables raw sends entirely.
    EMAIL_RAW_SEND_CALLERS: z.preprocess(
        (value) => (value === undefined || value === "" ? ["bff"] : String(value).split(",").map((s) => s.trim()).filter(Boolean)),
        z.array(z.string().regex(/^[a-z0-9-]+$/, "caller names are lowercase kebab-case"))
    ),
    EMAIL_IDEMPOTENCY_TTL_DAYS: intVar(30, { min: 1, max: 365 }),

    // Queue / outbox / retry / bulk tuning -- consumed from Phase 3 onward,
    // validated now so a wrong value fails early rather than mid-rollout.
    EMAIL_WORKER_CONCURRENCY: intVar(10, { min: 1, max: 200 }),
    // Optional per-queue overrides; 0 (the default) means "not overridden" --
    // callers fall back to EMAIL_WORKER_CONCURRENCY.
    EMAIL_CRITICAL_WORKER_CONCURRENCY: intVar(0, { min: 0, max: 200 }),
    EMAIL_TRANSACTIONAL_WORKER_CONCURRENCY: intVar(0, { min: 0, max: 200 }),
    EMAIL_OUTBOX_POLL_INTERVAL_MS: intVar(1000, { min: 100, max: 60000 }),
    EMAIL_OUTBOX_BATCH_SIZE: intVar(100, { min: 1, max: 1000 }),
    // How long a claimed-but-unpublished outbox row is treated as "another
    // publisher is actively handling it" before it becomes reclaimable again
    // (protects against a publisher process that crashed mid-publish).
    EMAIL_OUTBOX_CLAIM_STALE_MS: intVar(60000, { min: 1000, max: 600000 }),
    // Backoff for a row that failed to publish (e.g. Redis unreachable) --
    // distinct from the business retry schedule below, which governs
    // delivery-attempt retries, not publish attempts.
    EMAIL_OUTBOX_PUBLISH_RETRY_BASE_MS: intVar(2000, { min: 100, max: 60000 }),
    EMAIL_OUTBOX_PUBLISH_RETRY_MAX_MS: intVar(60000, { min: 1000, max: 600000 }),
    // After this many failed publish attempts for one outbox row, stop
    // auto-retrying and mark it PUBLISH_FAILED (operator-visible; the
    // message itself stays QUEUED/RETRY_WAIT in PostgreSQL, never lost).
    EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS: intVar(20, { min: 1, max: 1000 }),
    // Minimum interval between "publishing is degraded" log lines while a
    // dependency (Redis) stays down, so a sustained outage does not flood logs.
    EMAIL_OUTBOX_DEGRADED_LOG_INTERVAL_MS: intVar(10000, { min: 1000, max: 300000 }),

    EMAIL_RETRY_MAX_ATTEMPTS: intVar(6, { min: 1, max: 20 }),
    EMAIL_RETRY_BASE_DELAY_MS: intVar(30000, { min: 0, max: 86400000 }),
    EMAIL_RETRY_MAX_DELAY_MS: intVar(7200000, { min: 0, max: 86400000 }),
    EMAIL_RETRY_JITTER_MS: intVar(15000, { min: 0, max: 3600000 }),

    // Cached "are migrations up to date" readiness check (Phase 3 §37):
    // re-verified at most this often rather than on every /ready call.
    MIGRATION_READINESS_CACHE_MS: intVar(30000, { min: 1000, max: 600000 }),

    EMAIL_BULK_CHUNK_SIZE: intVar(250, { min: 1, max: 5000 }),
    // Fairness (Workstream 5): deliberately lower than EMAIL_WORKER_CONCURRENCY's
    // default (10) -- a tenant's large bulk campaign must never starve
    // critical/transactional sends, which run in a wholly separate process
    // (email-worker) and queue from bulk's own (email-bulk-worker, below).
    EMAIL_BULK_WORKER_CONCURRENCY: intVar(5, { min: 1, max: 100 }),
    // Workstream 5 (dedicated bulk domain): bulk job/recipient/chunk tuning.
    EMAIL_BULK_MAX_RECIPIENTS_PER_JOB: intVar(1000000, { min: 1, max: 5000000 }),
    // Bounds each POST .../recipients call -- audiences are uploaded across
    // as many bounded calls as needed, never one giant request/transaction.
    EMAIL_BULK_MAX_RECIPIENTS_PER_REQUEST: intVar(5000, { min: 1, max: 20000 }),
    EMAIL_BULK_CHUNK_POLL_INTERVAL_MS: intVar(2000, { min: 100, max: 60000 }),
    EMAIL_BULK_CHUNK_DISPATCH_BATCH_SIZE: intVar(20, { min: 1, max: 500 }),
    // How long a claimed-but-unpublished chunk is treated as "another
    // dispatcher is actively handling it" before it becomes reclaimable
    // again -- same reasoning as EMAIL_OUTBOX_CLAIM_STALE_MS.
    EMAIL_BULK_CHUNK_CLAIM_STALE_MS: intVar(60000, { min: 1000, max: 600000 }),
    // A chunk's own BullMQ job retry budget (distinct from the per-message
    // provider retry in EMAIL_RETRY_*): recipient acceptance inside a chunk
    // is idempotent per-recipient (see bulkChunkWorker.service.js), so
    // letting BullMQ itself retry a chunk job that crashed partway through
    // is safe -- already-accepted recipients are skipped, never re-sent.
    EMAIL_BULK_CHUNK_MAX_ATTEMPTS: intVar(5, { min: 1, max: 20 }),

    // Phase 4: provider/credential/reconciliation tuning.
    // A PROCESSING email older than this (email_messages.updated_at, which
    // the claim UPDATE always refreshes) is a reconciliation candidate --
    // see docs/phase-4-smtp-provider.md "Stale PROCESSING reconciliation".
    EMAIL_PROCESSING_STALE_MS: intVar(300000, { min: 10000, max: 86400000 }),
    EMAIL_RECONCILIATION_POLL_INTERVAL_MS: intVar(60000, { min: 1000, max: 3600000 }),
    // Phase 13 (idempotency TTL hardening): periodic cleanup of EXPIRED
    // email_idempotency_keys reservations, run from this same role on its
    // own (much slower) cadence -- not a new PM2 process. Bounded batch
    // deletion (EMAIL_IDEMPOTENCY_CLEANUP_BATCH_SIZE rows per DELETE) so a
    // large backlog is never a single giant statement.
    EMAIL_IDEMPOTENCY_CLEANUP_INTERVAL_MS: intVar(21600000, { min: 60000, max: 86400000 }),
    EMAIL_IDEMPOTENCY_CLEANUP_BATCH_SIZE: intVar(1000, { min: 1, max: 10000 }),
    EMAIL_PROVIDER_TRANSPORT_CACHE_SIZE: intVar(50, { min: 1, max: 1000 }),
    EMAIL_PROVIDER_TEST_TIMEOUT_MS: intVar(10000, { min: 1000, max: 120000 }),

    // Phase 6: delivery administration.
    // A DLQ entry may be manually redriven at most this many times before
    // POST /internal/dlq/:id/redrive refuses with a bounded, safe error --
    // never an infinite manual retry loop.
    EMAIL_DLQ_MAX_REDRIVES: intVar(3, { min: 1, max: 50 }),
    EMAIL_ADMIN_LIST_DEFAULT_LIMIT: intVar(50, { min: 1, max: 500 }),
    EMAIL_ADMIN_LIST_MAX_LIMIT: intVar(200, { min: 1, max: 1000 }),

    // Phase 7: template rendering.
    // Rendered HTML larger than this is rejected at publish/send time
    // (warning-only at preview) -- the same cap docs/architecture.md already
    // reserved for "rendered size cap".
    EMAIL_RENDER_MAX_HTML_BYTES: intVar(512000, { min: 1024, max: 5242880 }),
    EMAIL_TEMPLATE_LIST_DEFAULT_LIMIT: intVar(50, { min: 1, max: 500 }),
    EMAIL_TEMPLATE_LIST_MAX_LIMIT: intVar(200, { min: 1, max: 1000 }),
    // Phase 13 (spec §50): a per-(tenant, organization) abuse throttle on
    // test-send, counted against a durable DB query (email_messages rows
    // with classification='TEST' created in the trailing 24h) -- never an
    // in-memory counter, which would reset on every restart/deploy and be
    // meaningless across multiple email-api replicas.
    EMAIL_TEST_SEND_DAILY_LIMIT: intVar(100, { min: 1, max: 100000 }),

    // Phase 10: provider webhooks / delivery feedback / suppressions.
    // Bounded raw-payload size (spec §10) -- rejected before ANY parsing/verification work.
    EMAIL_WEBHOOK_MAX_PAYLOAD_BYTES: intVar(262144, { min: 1024, max: 5242880 }),
    // email-webhook-processor role poll loop (pure PostgreSQL, no Redis -- spec §30-31).
    EMAIL_WEBHOOK_PROCESSOR_POLL_INTERVAL_MS: intVar(2000, { min: 200, max: 60000 }),
    EMAIL_WEBHOOK_PROCESSOR_BATCH_SIZE: intVar(50, { min: 1, max: 500 }),
    // Bounded retry backoff for a transient processing failure (spec §33) --
    // never an infinite loop: after EMAIL_WEBHOOK_MAX_PROCESSING_ATTEMPTS the
    // event stays FAILED with no further automatic retry (manual reprocess only).
    EMAIL_WEBHOOK_RETRY_BASE_MS: intVar(5000, { min: 100, max: 300000 }),
    EMAIL_WEBHOOK_RETRY_MAX_MS: intVar(300000, { min: 1000, max: 3600000 }),
    EMAIL_WEBHOOK_MAX_PROCESSING_ATTEMPTS: intVar(8, { min: 1, max: 50 }),
    EMAIL_SUPPRESSION_LIST_DEFAULT_LIMIT: intVar(50, { min: 1, max: 500 }),
    EMAIL_SUPPRESSION_LIST_MAX_LIMIT: intVar(200, { min: 1, max: 1000 }),

    // Phase 13 (general per-tenant rate limiting -- a security/abuse
    // throttle, NOT a commercial/billing quota). Layer A: admission-time
    // limit on POST /internal/emails, scoped to (tenant_id, organization_id)
    // -- never a single global limiter, so one tenant can never starve
    // another's send capacity. Redis-backed (email-api already depends on
    // Redis for BullMQ) but deliberately NOT a hard dependency: Redis down
    // degrades this to "no throttle" rather than blocking durable
    // PostgreSQL acceptance (see emailAcceptance.service.js/
    // tenantRateLimit.service.js). Disabled by default -- this is an
    // operational policy decision each deployment opts into, with example
    // starting values, not a universal production default.
    EMAIL_TENANT_RATE_LIMIT_ENABLED: boolVar(false),
    EMAIL_TENANT_RATE_LIMIT_PER_MINUTE: intVar(300, { min: 1, max: 1000000 }),
    EMAIL_TENANT_RATE_LIMIT_BURST: intVar(100, { min: 1, max: 1000000 }),
    // Short timeout on the Redis round-trip itself (token-bucket EVAL / INCR)
    // so a slow/degraded Redis cannot meaningfully add to acceptance latency
    // before the "fail open" fallback kicks in.
    EMAIL_RATE_LIMIT_REDIS_TIMEOUT_MS: intVar(150, { min: 10, max: 5000 }),

    // Layer B: provider send throttling (max_concurrency / max_per_minute)
    // is configured PER provider_config_id (see migration 010 and
    // providerRequest.js) rather than by a single global env var -- distinct
    // providers (and distinct tenants' own SMTP accounts) have distinct
    // real-world limits. Same Redis-optional posture as Layer A: see
    // providerThrottle.service.js.
    EMAIL_PROVIDER_CONCURRENCY_SAFETY_TTL_MS: intVar(120000, { min: 5000, max: 600000 }),

    // Phase 13 (SMTP host SSRF / private-network policy, review finding #7).
    // Product decision: tenant-configured SMTP may only reach PUBLIC network
    // destinations in production; private/loopback/link-local/metadata
    // destinations are denied by default (see src/security/smtpDestinationPolicy.js).
    // This flag has NO effect in production regardless of its value -- the
    // ONLY way to reach a private destination there is
    // EMAIL_SMTP_PRIVATE_ALLOWLIST, a platform/infrastructure-only control
    // with no equivalent in the tenant-facing provider config schema.
    // Defaults true so local dev/test (Mailpit at 127.0.0.1:1025) keeps
    // working without extra configuration.
    EMAIL_SMTP_ALLOW_PRIVATE_NETWORKS: boolVar(true),
    // Comma-separated IPs/CIDRs a platform operator has explicitly vetted
    // for a private enterprise relay -- bypasses the private-network block
    // even in production. Empty by default.
    EMAIL_SMTP_PRIVATE_ALLOWLIST: z.preprocess(blankToUndefined, z.string().default("")),
    // Comma-separated SMTP destination ports. Deliberately a fixed allowlist
    // (not "any 1-65535") to reduce network-probing capability; includes
    // Mailpit's dev-only port (1025) so one static default works unchanged
    // across dev/test/production.
    EMAIL_SMTP_ALLOWED_PORTS: z.preprocess(blankToUndefined, z.string().default("25,465,587,2525,1025")),

    // Phase 14 (attachments, Workstream 1). Deployment/product settings,
    // not assumptions -- see attachmentResolution.service.js. Binaries are
    // NEVER stored in PostgreSQL; every limit here bounds what the trusted
    // document/storage service is allowed to report before this service
    // will reference it in an email.
    EMAIL_MAX_ATTACHMENTS: intVar(10, { min: 0, max: 100 }),
    EMAIL_MAX_ATTACHMENT_BYTES: intVar(10485760, { min: 1024, max: 104857600 }),
    EMAIL_MAX_TOTAL_ATTACHMENT_BYTES: intVar(20971520, { min: 1024, max: 209715200 }),
    // Content-type allowlist (spec 1.4: "reject dangerous content according
    // to your product policy"). Deliberately excludes executables and
    // script-bearing types (no .exe/.js/.html/.svg) by default.
    EMAIL_ATTACHMENT_ALLOWED_CONTENT_TYPES: z.preprocess(
        blankToUndefined,
        z
            .string()
            .default(
                "application/pdf,image/png,image/jpeg,image/gif,image/webp,text/plain,text/csv,application/zip,application/msword,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            )
    ),
    // The trusted internal document/storage contract this service resolves
    // storage_object_id against (spec 1.1). Unset (the default) disables
    // attachments entirely -- a send carrying an `attachments` array fails
    // fast and clearly rather than accepting a reference it could never
    // actually fetch at send time (see disabledDocumentStorage.js).
    EMAIL_DOCUMENT_STORAGE_BASE_URL: z.preprocess(blankToUndefined, z.string().url("must be a valid URL").optional()),
    EMAIL_DOCUMENT_STORAGE_TOKEN: z.preprocess(blankToUndefined, tokenVar.optional()),
    EMAIL_DOCUMENT_STORAGE_TIMEOUT_MS: intVar(5000, { min: 100, max: 60000 }),

    // Phase 15 (Workstream 2, Platform/System Email). Governed template
    // allowlist for POST /internal/platform/emails (spec 2.3: identity-service
    // supplies variables only, never arbitrary RAW content). Using this
    // service's existing underscore template_code convention (migration 006's
    // CHECK constraint), not the spec's illustrative dotted examples.
    EMAIL_PLATFORM_TEMPLATE_CODES: z.preprocess(
        blankToUndefined,
        z.string().default("auth_password_reset,auth_otp,auth_email_verification,auth_account_invitation,security_password_changed")
    ),
})
    .refine((value) => !value.EMAIL_DOCUMENT_STORAGE_BASE_URL || Boolean(value.EMAIL_DOCUMENT_STORAGE_TOKEN), {
        message: "EMAIL_DOCUMENT_STORAGE_TOKEN is required whenever EMAIL_DOCUMENT_STORAGE_BASE_URL is set",
        path: ["EMAIL_DOCUMENT_STORAGE_TOKEN"],
    })
    .refine((value) => Boolean(value.SECRET_ENCRYPTION_KEYS) === Boolean(value.SECRET_ENCRYPTION_ACTIVE_KEY_ID), {
        message: "SECRET_ENCRYPTION_KEYS and SECRET_ENCRYPTION_ACTIVE_KEY_ID must both be set, or neither (see src/security/encryptionKeyring.js)",
        path: ["SECRET_ENCRYPTION_ACTIVE_KEY_ID"],
    });

class EnvValidationError extends Error {
    constructor(issues) {
        super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i.variable}: ${i.message}`).join("\n")}`);
        this.name = "EnvValidationError";
        this.issues = issues;
    }
}

const toIssues = (zodError) =>
    zodError.issues.map((issue) => ({
        variable: issue.path.join(".") || "(root)",
        message: issue.message,
    }));

/**
 * Validate configuration.
 * @param {{ source?: object, dotenvPath?: string, loadDotenv?: boolean }} [options]
 *   source      object to read from (defaults to process.env)
 *   loadDotenv  load .env into process.env first (default: only when source is process.env)
 * @returns {Readonly<object>} validated configuration
 * @throws {EnvValidationError}
 */
const loadEnv = ({ source = process.env, dotenvPath, loadDotenv } = {}) => {
    const shouldLoadDotenv = loadDotenv ?? source === process.env;
    if (shouldLoadDotenv) {
        dotenv.config({ path: dotenvPath || path.resolve(process.cwd(), ".env") });
    }

    const result = schema.safeParse(source);
    if (!result.success) {
        throw new EnvValidationError(toIssues(result.error));
    }
    return Object.freeze(result.data);
};

// Minimal loader for tooling that only needs the database (migrations).
const loadDatabaseEnv = ({ source = process.env, dotenvPath } = {}) => {
    if (source === process.env) {
        dotenv.config({ path: dotenvPath || path.resolve(process.cwd(), ".env") });
    }
    const result = z
        .object({
            DATABASE_URL: urlVar(["postgres:", "postgresql:"], "DATABASE_URL"),
            DATABASE_CONNECT_TIMEOUT_MS: intVar(5000, { min: 100, max: 60000 }),
        })
        .safeParse(source);
    if (!result.success) {
        throw new EnvValidationError(toIssues(result.error));
    }
    return Object.freeze(result.data);
};

let cached = null;
/** Process-wide singleton (first call validates; later calls reuse). */
const getEnv = () => {
    if (!cached) cached = loadEnv();
    return cached;
};

module.exports = { loadEnv, loadDatabaseEnv, getEnv, EnvValidationError, PROCESS_ROLES, LOG_LEVELS };
