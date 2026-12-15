-- Clean Baseline Schema for Fresh Portfolio Installations
-- Reflects the final simplified schema after migrations 001..017.
-- For existing databases, run `npm run migrate` instead of executing this file directly.

CREATE OR REPLACE FUNCTION email_set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 1. Simple email templates (tenant/organization scoped)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_templates (
    id                 BIGSERIAL PRIMARY KEY,
    scope_type         VARCHAR(20) NOT NULL CHECK (scope_type IN ('TENANT', 'ORGANIZATION')),
    tenant_id          BIGINT NOT NULL CHECK (tenant_id > 0),
    organization_id    BIGINT NULL CHECK (organization_id IS NULL OR organization_id > 0),
    template_code      VARCHAR(100) NOT NULL CHECK (template_code ~ '^[a-z0-9]+(_[a-z0-9]+)*$'),
    name               VARCHAR(200) NOT NULL,
    description        TEXT NULL,
    category           VARCHAR(50) NULL,
    event_code         VARCHAR(100) NULL,
    subject_template   TEXT NOT NULL DEFAULT '',
    html_template      TEXT NULL,
    text_template      TEXT NULL,
    variable_schema    JSONB NOT NULL DEFAULT '{"type":"object","required":[],"properties":{}}'::jsonb,
    sample_data        JSONB NULL,
    active             BOOLEAN NOT NULL DEFAULT true,
    created_by_user_id BIGINT NULL,
    updated_by_user_id BIGINT NULL,
    actor_type         VARCHAR(20) NOT NULL CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    archived_at        TIMESTAMPTZ NULL,
    CONSTRAINT ck_email_templates_scope CHECK (
        (scope_type = 'TENANT' AND organization_id IS NULL) OR
        (scope_type = 'ORGANIZATION' AND organization_id IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_email_templates_scope_code
    ON email_templates (scope_type, tenant_id, COALESCE(organization_id, 0), template_code)
    WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_email_templates_scope_updated
    ON email_templates (tenant_id, organization_id, updated_at DESC);

CREATE TRIGGER trg_email_templates_updated_at
    BEFORE UPDATE ON email_templates
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- ---------------------------------------------------------------------------
-- 2. Email messages (authoritative record + frozen rendered content snapshot)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_messages (
    id                    BIGSERIAL PRIMARY KEY,
    tenant_id             BIGINT NOT NULL CHECK (tenant_id > 0),
    organization_id       BIGINT NOT NULL CHECK (organization_id > 0),
    user_id               BIGINT NULL,
    actor_type            VARCHAR(20) NOT NULL CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),
    software_id           BIGINT NULL,
    caller                VARCHAR(40) NOT NULL,
    event_code            VARCHAR(100) NULL,
    template_code         VARCHAR(100) NULL,
    template_id           BIGINT NULL REFERENCES email_templates (id) ON DELETE SET NULL,
    classification        VARCHAR(16) NOT NULL DEFAULT 'STANDARD' CHECK (classification IN ('STANDARD', 'TEST', 'BULK')),
    priority              VARCHAR(16) NOT NULL CHECK (priority IN ('critical', 'transactional', 'bulk')),
    queue_name            VARCHAR(40) NOT NULL,
    content_mode          VARCHAR(16) NOT NULL CHECK (content_mode IN ('TEMPLATE', 'RAW')),
    subject               TEXT NULL,
    rendered_html         TEXT NULL,
    rendered_text         TEXT NULL,
    template_data         JSONB NULL,
    reply_to              VARCHAR(320) NULL,
    status                VARCHAR(32) NOT NULL DEFAULT 'QUEUED'
                          CHECK (status IN ('QUEUED', 'PROCESSING', 'RETRY_WAIT', 'ACCEPTED', 'FAILED_TERMINAL', 'CANCELLED', 'DELIVERY_UNKNOWN')),
    attempt_count         INTEGER NOT NULL DEFAULT 0,
    next_retry_at         TIMESTAMPTZ NULL,
    idempotency_key       VARCHAR(200) NOT NULL,
    request_id            VARCHAR(128) NULL,
    provider              VARCHAR(20) NULL,
    provider_message_id   VARCHAR(255) NULL,
    accepted_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    submission_started_at TIMESTAMPTZ NULL,
    provider_submitted_at TIMESTAMPTZ NULL,
    provider_accepted_at  TIMESTAMPTZ NULL,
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

CREATE INDEX IF NOT EXISTS ix_email_messages_scope_idempotency ON email_messages (tenant_id, organization_id, idempotency_key);
CREATE INDEX IF NOT EXISTS ix_email_messages_scope_created ON email_messages (tenant_id, organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_email_messages_scope_status_created ON email_messages (tenant_id, organization_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_email_messages_template ON email_messages (template_id) WHERE template_id IS NOT NULL;

CREATE TRIGGER trg_email_messages_updated_at
    BEFORE UPDATE ON email_messages
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- ---------------------------------------------------------------------------
-- 3. Recipients, delivery attempts, outbox, idempotency, transitions, DLQ
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_recipients (
    id               BIGSERIAL PRIMARY KEY,
    email_id         BIGINT NOT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    tenant_id        BIGINT NOT NULL CHECK (tenant_id > 0),
    organization_id  BIGINT NOT NULL CHECK (organization_id > 0),
    recipient_type   VARCHAR(3) NOT NULL CHECK (recipient_type IN ('TO', 'CC', 'BCC')),
    email_address    VARCHAR(320) NOT NULL,
    normalized_email VARCHAR(320) NOT NULL,
    display_name     VARCHAR(200) NULL,
    status           VARCHAR(32) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'FAILED', 'CANCELLED')),
    accepted_at      TIMESTAMPTZ NULL,
    failed_at        TIMESTAMPTZ NULL,
    error_code       VARCHAR(64) NULL,
    error_message    TEXT NULL,
    metadata         JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (email_id, normalized_email)
);

CREATE INDEX IF NOT EXISTS ix_email_recipients_email ON email_recipients (email_id);

CREATE TRIGGER trg_email_recipients_updated_at
    BEFORE UPDATE ON email_recipients
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

CREATE TABLE IF NOT EXISTS email_delivery_attempts (
    id                          BIGSERIAL PRIMARY KEY,
    email_id                    BIGINT NOT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    recipient_id                BIGINT NULL REFERENCES email_recipients (id) ON DELETE RESTRICT,
    tenant_id                   BIGINT NOT NULL CHECK (tenant_id > 0),
    organization_id             BIGINT NOT NULL CHECK (organization_id > 0),
    attempt_no                  INTEGER NOT NULL CHECK (attempt_no >= 1),
    provider                    VARCHAR(20) NULL,
    result                      VARCHAR(32) NULL CHECK (result IS NULL OR result IN ('SUCCESS', 'RETRYABLE_FAILURE', 'PERMANENT_FAILURE', 'AMBIGUOUS')),
    error_class                 VARCHAR(16) NULL CHECK (error_class IS NULL OR error_class IN ('RETRYABLE', 'PERMANENT', 'AMBIGUOUS', 'POLICY')),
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

CREATE TRIGGER trg_email_delivery_attempts_updated_at
    BEFORE UPDATE ON email_delivery_attempts
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

CREATE TABLE IF NOT EXISTS email_outbox (
    id              BIGSERIAL PRIMARY KEY,
    email_id        BIGINT NOT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    tenant_id       BIGINT NOT NULL CHECK (tenant_id > 0),
    organization_id BIGINT NOT NULL CHECK (organization_id > 0),
    queue_name      VARCHAR(40) NOT NULL,
    job_name        VARCHAR(40) NOT NULL,
    job_id          VARCHAR(120) NOT NULL UNIQUE,
    payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
    status          VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PUBLISHED', 'PUBLISH_FAILED', 'CANCELLED')),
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

CREATE INDEX IF NOT EXISTS ix_email_outbox_pending ON email_outbox (available_at, id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS ix_email_outbox_email ON email_outbox (email_id);

CREATE TRIGGER trg_email_outbox_updated_at
    BEFORE UPDATE ON email_outbox
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

CREATE TABLE IF NOT EXISTS email_idempotency_keys (
    id                BIGSERIAL PRIMARY KEY,
    tenant_id         BIGINT NOT NULL CHECK (tenant_id > 0),
    organization_id   BIGINT NOT NULL CHECK (organization_id > 0),
    idempotency_key   VARCHAR(200) NOT NULL,
    operation         VARCHAR(40) NOT NULL DEFAULT 'send',
    request_hash      CHAR(64) NOT NULL,
    email_id          BIGINT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    response_snapshot JSONB NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at        TIMESTAMPTZ NULL,
    CONSTRAINT uq_email_idempotency_keys_tenant_org_key UNIQUE (tenant_id, organization_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS ix_email_idempotency_keys_expires ON email_idempotency_keys (expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS email_status_transitions (
    id              BIGSERIAL PRIMARY KEY,
    email_id        BIGINT NOT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    tenant_id       BIGINT NOT NULL CHECK (tenant_id > 0),
    organization_id BIGINT NOT NULL CHECK (organization_id > 0),
    from_status     VARCHAR(32) NULL,
    to_status       VARCHAR(32) NOT NULL,
    reason          VARCHAR(100) NULL,
    actor_type      VARCHAR(20) NOT NULL CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),
    user_id         BIGINT NULL,
    request_id      VARCHAR(128) NULL,
    attempt_no      INTEGER NULL,
    metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_email_status_transitions_email ON email_status_transitions (email_id, created_at);

CREATE TABLE IF NOT EXISTS email_dlq_entries (
    id                  BIGSERIAL PRIMARY KEY,
    tenant_id           BIGINT NOT NULL CHECK (tenant_id > 0),
    organization_id     BIGINT NOT NULL CHECK (organization_id > 0),
    email_id            BIGINT NOT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    source_queue        VARCHAR(40) NOT NULL,
    terminal_reason     VARCHAR(100) NOT NULL,
    error_class         VARCHAR(16) NULL CHECK (error_class IS NULL OR error_class IN ('RETRYABLE', 'PERMANENT', 'AMBIGUOUS', 'POLICY')),
    error_code          VARCHAR(64) NULL,
    error_message       TEXT NULL,
    attempt_count       INTEGER NOT NULL CHECK (attempt_count >= 1),
    status              VARCHAR(20) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'REDRIVEN', 'RESOLVED')),
    redrive_count       INTEGER NOT NULL DEFAULT 0,
    last_redriven_at    TIMESTAMPTZ NULL,
    redriven_by_user_id BIGINT NULL,
    resolved_at         TIMESTAMPTZ NULL,
    resolved_by_user_id BIGINT NULL,
    resolution_note     TEXT NULL,
    actor_type          VARCHAR(20) NOT NULL DEFAULT 'SYSTEM' CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_email_dlq_entries_scope_status ON email_dlq_entries (tenant_id, organization_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_email_dlq_entries_email ON email_dlq_entries (email_id);

CREATE TRIGGER trg_email_dlq_entries_updated_at
    BEFORE UPDATE ON email_dlq_entries
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- ---------------------------------------------------------------------------
-- 4. Bulk email jobs, audience snapshots, and chunk dispatch
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_bulk_jobs (
    id               BIGSERIAL PRIMARY KEY,
    tenant_id        BIGINT NOT NULL CHECK (tenant_id > 0),
    organization_id  BIGINT NOT NULL CHECK (organization_id > 0),
    user_id          BIGINT NULL,
    actor_type       VARCHAR(20) NOT NULL DEFAULT 'USER' CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),
    caller           VARCHAR(40) NOT NULL,
    display_name     VARCHAR(200) NOT NULL,
    template_code    VARCHAR(100) NOT NULL,
    template_id      BIGINT NULL,
    status           VARCHAR(20) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'QUEUED', 'PROCESSING', 'PAUSED', 'COMPLETED', 'CANCELLED', 'FAILED')),
    chunk_size       INTEGER NOT NULL CHECK (chunk_size > 0),
    total_count      INTEGER NOT NULL DEFAULT 0 CHECK (total_count >= 0),
    queued_count     INTEGER NOT NULL DEFAULT 0 CHECK (queued_count >= 0),
    accepted_count   INTEGER NOT NULL DEFAULT 0 CHECK (accepted_count >= 0),
    suppressed_count INTEGER NOT NULL DEFAULT 0 CHECK (suppressed_count >= 0),
    failed_count     INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
    cancelled_count  INTEGER NOT NULL DEFAULT 0 CHECK (cancelled_count >= 0),
    error_message    TEXT NULL,
    finalized_at     TIMESTAMPTZ NULL,
    started_at       TIMESTAMPTZ NULL,
    completed_at     TIMESTAMPTZ NULL,
    cancelled_at     TIMESTAMPTZ NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_email_bulk_jobs_scope_status ON email_bulk_jobs (tenant_id, organization_id, status, created_at DESC);

CREATE TRIGGER trg_email_bulk_jobs_updated_at
    BEFORE UPDATE ON email_bulk_jobs
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

CREATE TABLE IF NOT EXISTS email_bulk_chunks (
    id              BIGSERIAL PRIMARY KEY,
    bulk_job_id     BIGINT NOT NULL REFERENCES email_bulk_jobs (id) ON DELETE RESTRICT,
    chunk_index     INTEGER NOT NULL,
    recipient_count INTEGER NOT NULL CHECK (recipient_count > 0),
    status          VARCHAR(20) NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'PUBLISHED', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED')),
    claimed_by      VARCHAR(200) NULL,
    claimed_at      TIMESTAMPTZ NULL,
    published_at    TIMESTAMPTZ NULL,
    started_at      TIMESTAMPTZ NULL,
    completed_at    TIMESTAMPTZ NULL,
    last_error      TEXT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (bulk_job_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS ix_email_bulk_chunks_dispatch ON email_bulk_chunks (status, id) WHERE status = 'QUEUED';

CREATE TRIGGER trg_email_bulk_chunks_updated_at
    BEFORE UPDATE ON email_bulk_chunks
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

CREATE TABLE IF NOT EXISTS email_bulk_recipients (
    id               BIGSERIAL PRIMARY KEY,
    bulk_job_id      BIGINT NOT NULL REFERENCES email_bulk_jobs (id) ON DELETE RESTRICT,
    tenant_id        BIGINT NOT NULL CHECK (tenant_id > 0),
    organization_id  BIGINT NOT NULL CHECK (organization_id > 0),
    seq              BIGINT NOT NULL,
    email_address    VARCHAR(320) NOT NULL,
    normalized_email VARCHAR(320) NOT NULL,
    recipient_name   VARCHAR(200) NULL,
    template_data    JSONB NULL,
    chunk_id         BIGINT NULL REFERENCES email_bulk_chunks (id) ON DELETE RESTRICT,
    status           VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'SUPPRESSED', 'FAILED', 'CANCELLED')),
    email_id         BIGINT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    error_code       VARCHAR(64) NULL,
    error_message    TEXT NULL,
    processed_at     TIMESTAMPTZ NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (bulk_job_id, seq)
);

CREATE INDEX IF NOT EXISTS ix_email_bulk_recipients_chunk_status ON email_bulk_recipients (chunk_id, status) WHERE chunk_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_email_bulk_recipients_job_status ON email_bulk_recipients (bulk_job_id, status);
