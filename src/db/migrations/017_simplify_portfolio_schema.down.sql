-- 017_simplify_portfolio_schema.down.sql
-- Structural rollback of 017_simplify_portfolio_schema.sql so `migrate.js down`
-- restores the prior table/column/constraint layout for migration tooling tests.
--
-- IMPORTANT: Data deleted or dropped when running 017 up (PLATFORM rows,
-- non-active template versions, layouts, provider configs, sender identities,
-- webhook events, suppressions, attachments) CANNOT be recovered by this down
-- migration.

-- 1. Widen status CHECK constraints back to 002 values
ALTER TABLE email_recipients DROP CONSTRAINT IF EXISTS email_recipients_status_check;
ALTER TABLE email_recipients
    ADD CONSTRAINT email_recipients_status_check
    CHECK (status IN (
        'PENDING', 'ACCEPTED', 'DELIVERED', 'BOUNCED', 'COMPLAINED',
        'FAILED', 'SUPPRESSED', 'CANCELLED', 'UNKNOWN'
    ));

ALTER TABLE email_messages DROP CONSTRAINT IF EXISTS email_messages_status_check;
ALTER TABLE email_messages
    ADD CONSTRAINT email_messages_status_check
    CHECK (status IN (
        'QUEUED', 'PROCESSING', 'RETRY_WAIT', 'ACCEPTED', 'DELIVERED',
        'PARTIALLY_DELIVERED', 'BOUNCED', 'COMPLAINED', 'FAILED_TERMINAL',
        'CANCELLED', 'SUPPRESSED', 'DELIVERY_UNKNOWN'
    ));

-- 2. Restore dropped columns on retained tables
ALTER TABLE email_recipients
    ADD COLUMN IF NOT EXISTS provider_recipient_id VARCHAR(255) NULL,
    ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS bounced_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS complained_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS suppressed_reason VARCHAR(40) NULL,
    ADD COLUMN IF NOT EXISTS last_webhook_event_at TIMESTAMPTZ NULL;

ALTER TABLE email_bulk_jobs
    ADD COLUMN IF NOT EXISTS template_version_id BIGINT NULL,
    ADD COLUMN IF NOT EXISTS sender_identity_id BIGINT NULL,
    ADD COLUMN IF NOT EXISTS provider_config_id BIGINT NULL;

ALTER TABLE email_delivery_attempts
    ADD COLUMN IF NOT EXISTS provider_config_id BIGINT NULL;

ALTER TABLE email_messages
    ADD COLUMN IF NOT EXISTS scope_type VARCHAR(20) NOT NULL DEFAULT 'TENANT_ORG' CHECK (scope_type IN ('TENANT_ORG', 'PLATFORM')),
    ADD COLUMN IF NOT EXISTS template_version_id BIGINT NULL,
    ADD COLUMN IF NOT EXISTS provider_config_id BIGINT NULL,
    ADD COLUMN IF NOT EXISTS sender_identity_id BIGINT NULL,
    ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ NULL;

-- 3. Restore dropped provider/sender/webhook/suppression/attachment tables
CREATE TABLE IF NOT EXISTS email_provider_catalog (
    id              BIGSERIAL PRIMARY KEY,
    provider_code   VARCHAR(20) NOT NULL UNIQUE,
    display_name    VARCHAR(100) NOT NULL,
    provider_type   VARCHAR(20) NOT NULL CHECK (provider_type IN ('SMTP', 'SES', 'RESEND', 'SENDGRID', 'TEST')),
    capabilities    JSONB NOT NULL DEFAULT '{}'::jsonb,
    active          BOOLEAN NOT NULL DEFAULT true,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_provider_configs (
    id                         BIGSERIAL PRIMARY KEY,
    scope_type                 VARCHAR(20) NOT NULL DEFAULT 'TENANT_ORG' CHECK (scope_type IN ('TENANT_ORG', 'PLATFORM')),
    tenant_id                  BIGINT NULL,
    organization_id            BIGINT NULL,
    user_id                    BIGINT NULL,
    actor_type                 VARCHAR(20) NOT NULL DEFAULT 'SYSTEM',
    provider_catalog_id        BIGINT NOT NULL REFERENCES email_provider_catalog (id) ON DELETE RESTRICT,
    provider_code              VARCHAR(20) NOT NULL,
    display_name               VARCHAR(100) NOT NULL,
    encrypted_config           TEXT NOT NULL,
    encryption_version         INTEGER NOT NULL DEFAULT 1,
    encryption_key_id          VARCHAR(100) NOT NULL DEFAULT 'default',
    secret_fingerprint         CHAR(64) NOT NULL,
    webhook_secret_encrypted   TEXT NULL,
    webhook_secret_fingerprint CHAR(64) NULL,
    webhook_secret_key_id      VARCHAR(100) NULL,
    priority                   INTEGER NOT NULL DEFAULT 100,
    active                     BOOLEAN NOT NULL DEFAULT true,
    is_default                 BOOLEAN NOT NULL DEFAULT false,
    max_concurrency            INTEGER NULL,
    max_per_minute             INTEGER NULL,
    last_tested_at             TIMESTAMPTZ NULL,
    last_test_status           VARCHAR(20) NULL,
    last_test_error_code       VARCHAR(64) NULL,
    archived_at                TIMESTAMPTZ NULL,
    created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_sender_identities (
    id                  BIGSERIAL PRIMARY KEY,
    scope_type          VARCHAR(20) NOT NULL DEFAULT 'TENANT_ORG' CHECK (scope_type IN ('TENANT_ORG', 'PLATFORM')),
    tenant_id           BIGINT NULL,
    organization_id     BIGINT NULL,
    user_id             BIGINT NULL,
    actor_type          VARCHAR(20) NOT NULL DEFAULT 'SYSTEM',
    provider_config_id  BIGINT NOT NULL REFERENCES email_provider_configs (id) ON DELETE RESTRICT,
    display_name        VARCHAR(200) NOT NULL,
    email_address       VARCHAR(320) NOT NULL,
    normalized_email    VARCHAR(320) NOT NULL,
    domain              VARCHAR(255) NOT NULL,
    verification_status VARCHAR(20) NOT NULL DEFAULT 'UNVERIFIED',
    active              BOOLEAN NOT NULL DEFAULT true,
    is_default          BOOLEAN NOT NULL DEFAULT false,
    verified_at         TIMESTAMPTZ NULL,
    archived_at         TIMESTAMPTZ NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_webhook_events (
    id                    BIGSERIAL PRIMARY KEY,
    provider_code         VARCHAR(20) NOT NULL,
    provider_config_id    BIGINT NOT NULL REFERENCES email_provider_configs (id) ON DELETE RESTRICT,
    tenant_id             BIGINT NOT NULL,
    organization_id       BIGINT NOT NULL,
    external_event_id     VARCHAR(255) NULL,
    fingerprint           CHAR(64) NOT NULL,
    external_message_id   VARCHAR(255) NULL,
    event_type            VARCHAR(60) NOT NULL,
    normalized_type       VARCHAR(20) NOT NULL,
    bounce_classification VARCHAR(20) NULL,
    recipient_email       VARCHAR(320) NULL,
    email_id              BIGINT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    recipient_id          BIGINT NULL REFERENCES email_recipients (id) ON DELETE RESTRICT,
    occurred_at           TIMESTAMPTZ NULL,
    received_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    verified              BOOLEAN NOT NULL DEFAULT false,
    processing_status     VARCHAR(20) NOT NULL DEFAULT 'RECEIVED',
    processed_at          TIMESTAMPTZ NULL,
    processing_attempts   INTEGER NOT NULL DEFAULT 0,
    next_attempt_at       TIMESTAMPTZ NULL,
    failure_reason        TEXT NULL,
    payload               JSONB NOT NULL,
    headers_safe          JSONB NOT NULL DEFAULT '{}'::jsonb,
    actor_type            VARCHAR(20) NOT NULL DEFAULT 'WEBHOOK',
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider_config_id, fingerprint)
);

CREATE TABLE IF NOT EXISTS email_suppressions (
    id                  BIGSERIAL PRIMARY KEY,
    tenant_id           BIGINT NOT NULL,
    organization_id     BIGINT NOT NULL,
    normalized_email    VARCHAR(320) NOT NULL,
    email_hash          CHAR(64) NOT NULL,
    reason              VARCHAR(20) NOT NULL,
    source              VARCHAR(40) NOT NULL,
    note                TEXT NULL,
    active              BOOLEAN NOT NULL DEFAULT true,
    email_id            BIGINT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    recipient_id        BIGINT NULL REFERENCES email_recipients (id) ON DELETE RESTRICT,
    webhook_event_id    BIGINT NULL REFERENCES email_webhook_events (id) ON DELETE RESTRICT,
    provider_config_id  BIGINT NULL REFERENCES email_provider_configs (id) ON DELETE RESTRICT,
    expires_at          TIMESTAMPTZ NULL,
    created_by_user_id  BIGINT NULL,
    actor_type          VARCHAR(20) NOT NULL,
    released_at         TIMESTAMPTZ NULL,
    released_by_user_id BIGINT NULL,
    release_reason      TEXT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_attachments (
    id                BIGSERIAL PRIMARY KEY,
    email_id          BIGINT NOT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    tenant_id         BIGINT NOT NULL,
    organization_id   BIGINT NOT NULL,
    storage_provider  VARCHAR(40) NOT NULL,
    storage_object_id VARCHAR(200) NOT NULL,
    storage_key       VARCHAR(500) NULL,
    original_filename VARCHAR(255) NOT NULL,
    content_type      VARCHAR(200) NOT NULL,
    size_bytes        BIGINT NOT NULL CHECK (size_bytes >= 0),
    checksum_sha256   CHAR(64) NULL,
    disposition       VARCHAR(20) NOT NULL DEFAULT 'ATTACHMENT',
    content_id        VARCHAR(200) NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. Restore layouts, template versions, and original email_templates shape
CREATE TABLE IF NOT EXISTS email_layouts (
    id              BIGSERIAL PRIMARY KEY,
    scope_type      VARCHAR(20) NOT NULL CHECK (scope_type IN ('PLATFORM', 'TENANT', 'ORGANIZATION')),
    tenant_id       BIGINT NULL,
    organization_id BIGINT NULL,
    user_id         BIGINT NULL,
    actor_type      VARCHAR(20) NOT NULL,
    layout_code     VARCHAR(100) NOT NULL,
    name            VARCHAR(200) NOT NULL,
    designer_schema JSONB NOT NULL DEFAULT '{"version":1,"styles":{},"header":[],"footer":[]}'::jsonb,
    active          BOOLEAN NOT NULL DEFAULT true,
    archived_at     TIMESTAMPTZ NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_template_versions (
    id                   BIGSERIAL PRIMARY KEY,
    template_id          BIGINT NOT NULL REFERENCES email_templates (id) ON DELETE RESTRICT,
    version_no           INTEGER NOT NULL CHECK (version_no >= 1),
    version_status       VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
    subject_template     TEXT NULL,
    preheader            TEXT NULL,
    designer_schema      JSONB NOT NULL DEFAULT '{"version":1,"blocks":[]}'::jsonb,
    compiled_html        TEXT NULL,
    compiled_text        TEXT NULL,
    variable_schema      JSONB NOT NULL DEFAULT '{"type":"object","required":[],"properties":{}}'::jsonb,
    sample_data          JSONB NULL,
    layout_id            BIGINT NULL REFERENCES email_layouts (id) ON DELETE RESTRICT,
    checksum             CHAR(64) NULL,
    source_version_id    BIGINT NULL REFERENCES email_template_versions (id) ON DELETE RESTRICT,
    created_by_user_id   BIGINT NULL,
    actor_type           VARCHAR(20) NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at         TIMESTAMPTZ NULL,
    published_by_user_id BIGINT NULL,
    archived_at          TIMESTAMPTZ NULL,
    UNIQUE (template_id, version_no)
);

ALTER TABLE email_templates
    DROP CONSTRAINT IF EXISTS ck_email_templates_scope,
    DROP CONSTRAINT IF EXISTS email_templates_scope_type_check,
    ALTER COLUMN tenant_id DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
    ADD COLUMN IF NOT EXISTS current_draft_version_id BIGINT NULL,
    ADD COLUMN IF NOT EXISTS published_version_id BIGINT NULL,
    DROP COLUMN IF EXISTS subject_template,
    DROP COLUMN IF EXISTS html_template,
    DROP COLUMN IF EXISTS text_template,
    DROP COLUMN IF EXISTS variable_schema,
    DROP COLUMN IF EXISTS sample_data,
    ADD CONSTRAINT email_templates_scope_type_check CHECK (scope_type IN ('PLATFORM', 'TENANT', 'ORGANIZATION')),
    ADD CONSTRAINT ck_email_templates_scope CHECK (
        (scope_type = 'PLATFORM'     AND tenant_id IS NULL     AND organization_id IS NULL) OR
        (scope_type = 'TENANT'       AND tenant_id IS NOT NULL AND organization_id IS NULL) OR
        (scope_type = 'ORGANIZATION' AND tenant_id IS NOT NULL AND organization_id IS NOT NULL)
    );

ALTER TABLE email_messages
    DROP CONSTRAINT IF EXISTS fk_email_messages_template,
    ADD CONSTRAINT fk_email_messages_template FOREIGN KEY (template_id) REFERENCES email_templates (id) ON DELETE RESTRICT;

-- 5. Restore nullable scope & COALESCE idempotency index
ALTER TABLE email_idempotency_keys
    DROP CONSTRAINT IF EXISTS uq_email_idempotency_keys_tenant_org_key,
    ALTER COLUMN tenant_id DROP NOT NULL,
    ALTER COLUMN organization_id DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_idempotency_keys_scope
    ON email_idempotency_keys (COALESCE(tenant_id, 0), COALESCE(organization_id, 0), idempotency_key);

ALTER TABLE email_messages
    ALTER COLUMN tenant_id DROP NOT NULL,
    ALTER COLUMN organization_id DROP NOT NULL,
    ADD CONSTRAINT ck_email_messages_scope CHECK (
        (scope_type = 'TENANT_ORG' AND tenant_id IS NOT NULL AND organization_id IS NOT NULL) OR
        (scope_type = 'PLATFORM'   AND tenant_id IS NULL     AND organization_id IS NULL)
    );
ALTER TABLE email_recipients ALTER COLUMN tenant_id DROP NOT NULL, ALTER COLUMN organization_id DROP NOT NULL;
ALTER TABLE email_status_transitions ALTER COLUMN tenant_id DROP NOT NULL, ALTER COLUMN organization_id DROP NOT NULL;
ALTER TABLE email_outbox ALTER COLUMN tenant_id DROP NOT NULL, ALTER COLUMN organization_id DROP NOT NULL;
ALTER TABLE email_delivery_attempts ALTER COLUMN tenant_id DROP NOT NULL, ALTER COLUMN organization_id DROP NOT NULL;
ALTER TABLE email_dlq_entries ALTER COLUMN tenant_id DROP NOT NULL, ALTER COLUMN organization_id DROP NOT NULL;
