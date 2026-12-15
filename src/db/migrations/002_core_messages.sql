-- 002_core_messages
-- Phase 2: authoritative persistence for accepted email work.
--   email_messages            one row per logical email (tenant/org owned, user nullable)
--   email_recipients          TO/CC/BCC rows, unique per (email, normalized address)
--   email_delivery_attempts   populated by workers from Phase 3 (schema only here)
--   email_outbox              transactional outbox; PENDING rows are claimed by the Phase 3 publisher
--   email_idempotency_keys    scoped idempotency reservation + request fingerprint
--   email_status_transitions  append-only status history
--
-- IDs are BIGSERIAL and travel through the service as strings.
-- Foreign keys use ON DELETE RESTRICT: delivery evidence can never be lost
-- by deleting a message row. Ordinary "delete" is soft (deleted_at).
-- No FKs to templates/providers/senders: those tables arrive in later phases.

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_messages (
    id                    BIGSERIAL PRIMARY KEY,
    tenant_id             BIGINT NOT NULL,
    organization_id       BIGINT NOT NULL,
    user_id               BIGINT NULL,
    actor_type            VARCHAR(20) NOT NULL
                          CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),
    software_id           BIGINT NULL,
    caller                VARCHAR(40) NOT NULL,

    event_code            VARCHAR(100) NULL,
    template_code         VARCHAR(100) NULL,
    template_version_id   BIGINT NULL,
    provider_config_id    BIGINT NULL,
    sender_identity_id    BIGINT NULL,

    classification        VARCHAR(16) NOT NULL DEFAULT 'STANDARD'
                          CHECK (classification IN ('STANDARD', 'TEST', 'BULK')),
    priority              VARCHAR(16) NOT NULL
                          CHECK (priority IN ('critical', 'transactional', 'bulk')),
    queue_name            VARCHAR(40) NOT NULL,
    content_mode          VARCHAR(16) NOT NULL
                          CHECK (content_mode IN ('TEMPLATE', 'RAW')),

    subject               TEXT NULL,
    rendered_html         TEXT NULL,
    rendered_text         TEXT NULL,
    template_data         JSONB NULL,
    reply_to              VARCHAR(320) NULL,

    status                VARCHAR(32) NOT NULL DEFAULT 'QUEUED'
                          CHECK (status IN (
                              'QUEUED', 'PROCESSING', 'RETRY_WAIT', 'ACCEPTED', 'DELIVERED',
                              'PARTIALLY_DELIVERED', 'BOUNCED', 'COMPLAINED', 'FAILED_TERMINAL',
                              'CANCELLED', 'SUPPRESSED', 'DELIVERY_UNKNOWN'
                          )),
    attempt_count         INTEGER NOT NULL DEFAULT 0,
    next_retry_at         TIMESTAMPTZ NULL,

    idempotency_key       VARCHAR(200) NOT NULL,
    request_id            VARCHAR(128) NULL,

    provider              VARCHAR(20) NULL,
    provider_message_id   VARCHAR(255) NULL,

    accepted_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    provider_submitted_at TIMESTAMPTZ NULL,
    provider_accepted_at  TIMESTAMPTZ NULL,
    delivered_at          TIMESTAMPTZ NULL,
    failed_at             TIMESTAMPTZ NULL,
    cancelled_at          TIMESTAMPTZ NULL,

    last_error_code       VARCHAR(64) NULL,
    last_error_message    TEXT NULL,

    archived_at           TIMESTAMPTZ NULL,
    deleted_at            TIMESTAMPTZ NULL,
    metadata              JSONB NOT NULL DEFAULT '{}'::jsonb,

    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_email_messages_scope_idempotency
    ON email_messages (tenant_id, organization_id, idempotency_key);
CREATE INDEX IF NOT EXISTS ix_email_messages_scope_created
    ON email_messages (tenant_id, organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_email_messages_scope_status
    ON email_messages (tenant_id, organization_id, status);
CREATE INDEX IF NOT EXISTS ix_email_messages_provider_message_id
    ON email_messages (provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_email_messages_retry_due
    ON email_messages (next_retry_at) WHERE status = 'RETRY_WAIT';

DROP TRIGGER IF EXISTS trg_email_messages_updated_at ON email_messages;
CREATE TRIGGER trg_email_messages_updated_at
    BEFORE UPDATE ON email_messages
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_recipients (
    id                    BIGSERIAL PRIMARY KEY,
    email_id              BIGINT NOT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    tenant_id             BIGINT NOT NULL,
    organization_id       BIGINT NOT NULL,
    recipient_type        VARCHAR(3) NOT NULL CHECK (recipient_type IN ('TO', 'CC', 'BCC')),
    email_address         VARCHAR(320) NOT NULL,
    normalized_email      VARCHAR(320) NOT NULL,
    display_name          VARCHAR(200) NULL,
    status                VARCHAR(32) NOT NULL DEFAULT 'PENDING'
                          CHECK (status IN (
                              'PENDING', 'ACCEPTED', 'DELIVERED', 'BOUNCED', 'COMPLAINED',
                              'FAILED', 'SUPPRESSED', 'CANCELLED', 'UNKNOWN'
                          )),
    provider_recipient_id VARCHAR(255) NULL,
    accepted_at           TIMESTAMPTZ NULL,
    delivered_at          TIMESTAMPTZ NULL,
    bounced_at            TIMESTAMPTZ NULL,
    failed_at             TIMESTAMPTZ NULL,
    suppressed_reason     VARCHAR(40) NULL,
    error_code            VARCHAR(64) NULL,
    error_message         TEXT NULL,
    metadata              JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (email_id, normalized_email)
);

CREATE INDEX IF NOT EXISTS ix_email_recipients_email
    ON email_recipients (email_id);
CREATE INDEX IF NOT EXISTS ix_email_recipients_scope_address
    ON email_recipients (tenant_id, organization_id, normalized_email);
CREATE INDEX IF NOT EXISTS ix_email_recipients_scope_status
    ON email_recipients (tenant_id, organization_id, status);

DROP TRIGGER IF EXISTS trg_email_recipients_updated_at ON email_recipients;
CREATE TRIGGER trg_email_recipients_updated_at
    BEFORE UPDATE ON email_recipients
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_delivery_attempts (
    id                          BIGSERIAL PRIMARY KEY,
    email_id                    BIGINT NOT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    recipient_id                BIGINT NULL REFERENCES email_recipients (id) ON DELETE RESTRICT,
    tenant_id                   BIGINT NOT NULL,
    organization_id             BIGINT NOT NULL,
    attempt_no                  INTEGER NOT NULL CHECK (attempt_no >= 1),
    provider                    VARCHAR(20) NULL,
    provider_config_id          BIGINT NULL,
    result                      VARCHAR(32) NULL
                                CHECK (result IS NULL OR result IN ('SUCCESS', 'RETRYABLE_FAILURE', 'PERMANENT_FAILURE', 'AMBIGUOUS')),
    error_class                 VARCHAR(16) NULL
                                CHECK (error_class IS NULL OR error_class IN ('RETRYABLE', 'PERMANENT', 'AMBIGUOUS', 'POLICY')),
    error_code                  VARCHAR(64) NULL,
    error_message               TEXT NULL,
    retryable                   BOOLEAN NULL,
    started_at                  TIMESTAMPTZ NULL,
    completed_at                TIMESTAMPTZ NULL,
    next_retry_at               TIMESTAMPTZ NULL,
    provider_response_reference TEXT NULL,
    worker_id                   VARCHAR(120) NULL,
    created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (email_id, attempt_no)
);

CREATE INDEX IF NOT EXISTS ix_email_delivery_attempts_scope_started
    ON email_delivery_attempts (tenant_id, organization_id, started_at DESC);

DROP TRIGGER IF EXISTS trg_email_delivery_attempts_updated_at ON email_delivery_attempts;
CREATE TRIGGER trg_email_delivery_attempts_updated_at
    BEFORE UPDATE ON email_delivery_attempts
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- ---------------------------------------------------------------------------
-- Transactional outbox. Phase 2 writes PENDING (and CANCELLED on cancel).
-- Phase 3 publisher claim contract:
--   SELECT ... WHERE status = 'PENDING' AND available_at <= now()
--   ORDER BY available_at, id LIMIT $batch FOR UPDATE SKIP LOCKED
--   -> Queue.add(job_name, payload, { jobId: job_id })
--   -> UPDATE ... SET status = 'PUBLISHED', published_at = now() WHERE id = $1 AND status = 'PENDING'
-- A row cancelled between claim and publish is rejected by that status predicate;
-- workers additionally re-check email_messages.status before any provider call.
CREATE TABLE IF NOT EXISTS email_outbox (
    id              BIGSERIAL PRIMARY KEY,
    email_id        BIGINT NOT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    tenant_id       BIGINT NOT NULL,
    organization_id BIGINT NOT NULL,
    queue_name      VARCHAR(40) NOT NULL,
    job_name        VARCHAR(40) NOT NULL,
    job_id          VARCHAR(120) NOT NULL UNIQUE,
    payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
    status          VARCHAR(20) NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN ('PENDING', 'PUBLISHED', 'PUBLISH_FAILED', 'CANCELLED')),
    available_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at    TIMESTAMPTZ NULL,
    cancelled_at    TIMESTAMPTZ NULL,
    attempt_count   INTEGER NOT NULL DEFAULT 0,
    last_error      TEXT NULL,
    claimed_by      VARCHAR(120) NULL,
    claimed_at      TIMESTAMPTZ NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_email_outbox_pending
    ON email_outbox (available_at, id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS ix_email_outbox_email
    ON email_outbox (email_id);

DROP TRIGGER IF EXISTS trg_email_outbox_updated_at ON email_outbox;
CREATE TRIGGER trg_email_outbox_updated_at
    BEFORE UPDATE ON email_outbox
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- ---------------------------------------------------------------------------
-- Idempotency reservation. The unique index makes concurrent identical
-- requests serialize on INSERT ... ON CONFLICT DO NOTHING: the second waits
-- for the first transaction, then sees the committed row.
CREATE TABLE IF NOT EXISTS email_idempotency_keys (
    id                BIGSERIAL PRIMARY KEY,
    tenant_id         BIGINT NOT NULL,
    organization_id   BIGINT NOT NULL,
    idempotency_key   VARCHAR(200) NOT NULL,
    operation         VARCHAR(40) NOT NULL DEFAULT 'send',
    request_hash      CHAR(64) NOT NULL,
    email_id          BIGINT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    response_snapshot JSONB NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at        TIMESTAMPTZ NULL,
    UNIQUE (tenant_id, organization_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS ix_email_idempotency_keys_expires
    ON email_idempotency_keys (expires_at) WHERE expires_at IS NOT NULL;

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_status_transitions (
    id              BIGSERIAL PRIMARY KEY,
    email_id        BIGINT NOT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    tenant_id       BIGINT NOT NULL,
    organization_id BIGINT NOT NULL,
    from_status     VARCHAR(32) NULL,
    to_status       VARCHAR(32) NOT NULL,
    reason          VARCHAR(100) NULL,
    actor_type      VARCHAR(20) NOT NULL
                    CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),
    user_id         BIGINT NULL,
    request_id      VARCHAR(128) NULL,
    attempt_no      INTEGER NULL,
    metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_email_status_transitions_email
    ON email_status_transitions (email_id, created_at);
