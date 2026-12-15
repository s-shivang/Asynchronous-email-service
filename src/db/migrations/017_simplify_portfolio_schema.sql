-- 017_simplify_portfolio_schema.sql
-- Forward migration converting the enterprise multi-provider/webhook/versioned
-- schema (migrations 001..016) into the simplified portfolio schema.
--
-- IRREVERSIBLE DATA LOSS NOTICE:
--   Applying this migration permanently drops tables and columns for removed
--   features: email_layouts, email_template_versions (non-active versions),
--   email_provider_catalog, email_provider_configs, email_sender_identities,
--   email_webhook_events, email_suppressions, email_attachments, and any
--   PLATFORM-scoped rows (tenant_id IS NULL / organization_id IS NULL).
--   A down migration (017_simplify_portfolio_schema.down.sql) can restore
--   the empty schema structures, NOT the deleted data.
--
-- Historical status mapping (without falsifying outcomes):
--   - DELIVERED / PARTIALLY_DELIVERED -> ACCEPTED (SMTP already accepted)
--   - BOUNCED / COMPLAINED / SUPPRESSED -> FAILED_TERMINAL (messages) / FAILED (recipients)
--   - UNKNOWN (recipients) -> FAILED

-- ---------------------------------------------------------------------------
-- 1. Remove platform-scope triggers & PLATFORM-scoped rows (012/013)
-- ---------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_email_recipients_scope_matches_parent ON email_recipients;
DROP TRIGGER IF EXISTS trg_email_status_transitions_scope_matches_parent ON email_status_transitions;
DROP TRIGGER IF EXISTS trg_email_outbox_scope_matches_parent ON email_outbox;
DROP TRIGGER IF EXISTS trg_email_delivery_attempts_scope_matches_parent ON email_delivery_attempts;
DROP TRIGGER IF EXISTS trg_email_dlq_entries_scope_matches_parent ON email_dlq_entries;
DROP TRIGGER IF EXISTS trg_email_idempotency_keys_scope_matches_parent ON email_idempotency_keys;
DROP FUNCTION IF EXISTS email_child_scope_matches_parent();

DELETE FROM email_attachments WHERE tenant_id IS NULL OR organization_id IS NULL;
DELETE FROM email_webhook_events WHERE tenant_id IS NULL OR organization_id IS NULL;
DELETE FROM email_suppressions WHERE tenant_id IS NULL OR organization_id IS NULL;
DELETE FROM email_dlq_entries WHERE tenant_id IS NULL OR organization_id IS NULL;
DELETE FROM email_delivery_attempts WHERE tenant_id IS NULL OR organization_id IS NULL;
DELETE FROM email_outbox WHERE tenant_id IS NULL OR organization_id IS NULL;
DELETE FROM email_status_transitions WHERE tenant_id IS NULL OR organization_id IS NULL;
DELETE FROM email_recipients WHERE tenant_id IS NULL OR organization_id IS NULL;
DELETE FROM email_idempotency_keys WHERE tenant_id IS NULL OR organization_id IS NULL;
DELETE FROM email_messages WHERE scope_type = 'PLATFORM' OR tenant_id IS NULL OR organization_id IS NULL;

-- Restore NOT NULL tenant/organization isolation constraints on retained core tables
ALTER TABLE email_messages
    DROP CONSTRAINT IF EXISTS ck_email_messages_scope,
    DROP COLUMN IF EXISTS scope_type,
    ALTER COLUMN tenant_id SET NOT NULL,
    ALTER COLUMN organization_id SET NOT NULL;

ALTER TABLE email_recipients
    ALTER COLUMN tenant_id SET NOT NULL,
    ALTER COLUMN organization_id SET NOT NULL;

ALTER TABLE email_status_transitions
    ALTER COLUMN tenant_id SET NOT NULL,
    ALTER COLUMN organization_id SET NOT NULL;

ALTER TABLE email_outbox
    ALTER COLUMN tenant_id SET NOT NULL,
    ALTER COLUMN organization_id SET NOT NULL;

ALTER TABLE email_delivery_attempts
    ALTER COLUMN tenant_id SET NOT NULL,
    ALTER COLUMN organization_id SET NOT NULL;

ALTER TABLE email_dlq_entries
    ALTER COLUMN tenant_id SET NOT NULL,
    ALTER COLUMN organization_id SET NOT NULL;

DROP INDEX IF EXISTS uq_email_idempotency_keys_scope;
ALTER TABLE email_idempotency_keys
    ALTER COLUMN tenant_id SET NOT NULL,
    ALTER COLUMN organization_id SET NOT NULL;
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'email_idempotency_keys'::regclass
          AND conname = 'uq_email_idempotency_keys_tenant_org_key'
    ) THEN
        ALTER TABLE email_idempotency_keys
            ADD CONSTRAINT uq_email_idempotency_keys_tenant_org_key UNIQUE (tenant_id, organization_id, idempotency_key);
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Simplify email_templates: preserve published content, drop versions/layouts
-- ---------------------------------------------------------------------------
ALTER TABLE email_templates
    ADD COLUMN IF NOT EXISTS subject_template TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS html_template    TEXT NULL,
    ADD COLUMN IF NOT EXISTS text_template    TEXT NULL,
    ADD COLUMN IF NOT EXISTS variable_schema  JSONB NOT NULL DEFAULT '{"type":"object","required":[],"properties":{}}'::jsonb,
    ADD COLUMN IF NOT EXISTS sample_data      JSONB NULL;

-- Migrate published (or current draft) version content directly onto email_templates
UPDATE email_templates t
SET subject_template = COALESCE(v.subject_template, ''),
    html_template    = COALESCE(v.compiled_html, t.html_template),
    text_template    = COALESCE(v.compiled_text, t.text_template),
    variable_schema  = COALESCE(v.variable_schema, t.variable_schema),
    sample_data      = COALESCE(v.sample_data, t.sample_data)
FROM email_template_versions v
WHERE v.id = COALESCE(t.published_version_id, t.current_draft_version_id);

-- Detach any messages/bulk jobs pointing to PLATFORM templates before deleting them
UPDATE email_messages m
SET template_id = NULL
FROM email_templates t
WHERE m.template_id = t.id AND t.scope_type = 'PLATFORM';

UPDATE email_bulk_jobs b
SET template_id = NULL
FROM email_templates t
WHERE b.template_id = t.id AND t.scope_type = 'PLATFORM';

-- Drop old template version FKs & columns
ALTER TABLE email_messages
    DROP CONSTRAINT IF EXISTS fk_email_messages_template,
    DROP CONSTRAINT IF EXISTS fk_email_messages_template_version,
    DROP COLUMN IF EXISTS template_version_id;
DROP INDEX IF EXISTS ix_email_messages_template;

ALTER TABLE email_bulk_jobs
    DROP COLUMN IF EXISTS template_version_id;

ALTER TABLE email_templates
    DROP CONSTRAINT IF EXISTS fk_email_templates_current_draft_version,
    DROP CONSTRAINT IF EXISTS fk_email_templates_published_version,
    DROP COLUMN IF EXISTS current_draft_version_id,
    DROP COLUMN IF EXISTS published_version_id,
    DROP COLUMN IF EXISTS status;

DELETE FROM email_templates WHERE scope_type = 'PLATFORM' OR tenant_id IS NULL;

ALTER TABLE email_templates
    DROP CONSTRAINT IF EXISTS ck_email_templates_scope,
    DROP CONSTRAINT IF EXISTS email_templates_scope_type_check,
    ALTER COLUMN tenant_id SET NOT NULL,
    ADD CONSTRAINT email_templates_scope_type_check CHECK (scope_type IN ('TENANT', 'ORGANIZATION')),
    ADD CONSTRAINT ck_email_templates_scope CHECK (
        (scope_type = 'TENANT' AND tenant_id IS NOT NULL AND organization_id IS NULL) OR
        (scope_type = 'ORGANIZATION' AND tenant_id IS NOT NULL AND organization_id IS NOT NULL)
    );

-- Re-add safe nullable FK so template deletion sets NULL on historical emails
ALTER TABLE email_messages
    ADD CONSTRAINT fk_email_messages_template
    FOREIGN KEY (template_id) REFERENCES email_templates (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS ix_email_messages_template
    ON email_messages (template_id) WHERE template_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_email_template_versions_immutable ON email_template_versions;
DROP TRIGGER IF EXISTS trg_email_template_versions_updated_at ON email_template_versions;
DROP FUNCTION IF EXISTS email_template_version_immutable();
DROP TABLE IF EXISTS email_template_versions;

DROP TRIGGER IF EXISTS trg_email_layouts_updated_at ON email_layouts;
DROP TABLE IF EXISTS email_layouts;

-- ---------------------------------------------------------------------------
-- 3. Drop attachments, webhooks, suppressions, senders, and multi-providers
-- ---------------------------------------------------------------------------
DROP TABLE IF EXISTS email_attachments;

DROP TRIGGER IF EXISTS trg_email_suppressions_updated_at ON email_suppressions;
DROP TABLE IF EXISTS email_suppressions;

DROP TRIGGER IF EXISTS trg_email_webhook_events_updated_at ON email_webhook_events;
DROP TABLE IF EXISTS email_webhook_events;

ALTER TABLE email_messages
    DROP CONSTRAINT IF EXISTS fk_email_messages_provider_config,
    DROP CONSTRAINT IF EXISTS fk_email_messages_sender_identity,
    DROP COLUMN IF EXISTS provider_config_id,
    DROP COLUMN IF EXISTS sender_identity_id,
    DROP COLUMN IF EXISTS delivered_at;

ALTER TABLE email_delivery_attempts
    DROP CONSTRAINT IF EXISTS fk_email_delivery_attempts_provider_config,
    DROP COLUMN IF EXISTS provider_config_id;

ALTER TABLE email_bulk_jobs
    DROP COLUMN IF EXISTS provider_config_id,
    DROP COLUMN IF EXISTS sender_identity_id;

ALTER TABLE email_recipients
    DROP COLUMN IF EXISTS provider_recipient_id,
    DROP COLUMN IF EXISTS delivered_at,
    DROP COLUMN IF EXISTS bounced_at,
    DROP COLUMN IF EXISTS complained_at,
    DROP COLUMN IF EXISTS suppressed_reason,
    DROP COLUMN IF EXISTS last_webhook_event_at;

DROP TRIGGER IF EXISTS trg_email_sender_identities_updated_at ON email_sender_identities;
DROP TABLE IF EXISTS email_sender_identities;

DROP TRIGGER IF EXISTS trg_email_provider_configs_updated_at ON email_provider_configs;
DROP TABLE IF EXISTS email_provider_configs;

DROP TRIGGER IF EXISTS trg_email_provider_catalog_updated_at ON email_provider_catalog;
DROP TABLE IF EXISTS email_provider_catalog;

-- ---------------------------------------------------------------------------
-- 4. Normalize historical statuses & tighten status CHECK constraints
-- ---------------------------------------------------------------------------
UPDATE email_messages
SET status = 'ACCEPTED'
WHERE status IN ('DELIVERED', 'PARTIALLY_DELIVERED');

UPDATE email_messages
SET status = 'FAILED_TERMINAL',
    failed_at = COALESCE(failed_at, now())
WHERE status IN ('BOUNCED', 'COMPLAINED', 'SUPPRESSED');

UPDATE email_recipients
SET status = 'ACCEPTED'
WHERE status = 'DELIVERED';

UPDATE email_recipients
SET status = 'FAILED',
    failed_at = COALESCE(failed_at, now())
WHERE status IN ('BOUNCED', 'COMPLAINED', 'SUPPRESSED', 'UNKNOWN');

ALTER TABLE email_messages DROP CONSTRAINT IF EXISTS email_messages_status_check;
ALTER TABLE email_messages
    ADD CONSTRAINT email_messages_status_check
    CHECK (status IN ('QUEUED', 'PROCESSING', 'RETRY_WAIT', 'ACCEPTED', 'FAILED_TERMINAL', 'CANCELLED', 'DELIVERY_UNKNOWN'));

ALTER TABLE email_recipients DROP CONSTRAINT IF EXISTS email_recipients_status_check;
ALTER TABLE email_recipients
    ADD CONSTRAINT email_recipients_status_check
    CHECK (status IN ('PENDING', 'ACCEPTED', 'FAILED', 'CANCELLED'));
