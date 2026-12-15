DROP TRIGGER IF EXISTS trg_email_idempotency_keys_scope_matches_parent ON email_idempotency_keys;
DROP TRIGGER IF EXISTS trg_email_dlq_entries_scope_matches_parent ON email_dlq_entries;
DROP TRIGGER IF EXISTS trg_email_delivery_attempts_scope_matches_parent ON email_delivery_attempts;
DROP TRIGGER IF EXISTS trg_email_outbox_scope_matches_parent ON email_outbox;
DROP TRIGGER IF EXISTS trg_email_status_transitions_scope_matches_parent ON email_status_transitions;
DROP TRIGGER IF EXISTS trg_email_recipients_scope_matches_parent ON email_recipients;
DROP FUNCTION IF EXISTS email_child_scope_matches_parent();

DROP INDEX IF EXISTS uq_email_sender_identities_scope_address;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_sender_identities_scope_address
    ON email_sender_identities (COALESCE(tenant_id, 0), COALESCE(organization_id, 0), provider_config_id, normalized_email) WHERE archived_at IS NULL;

DROP INDEX IF EXISTS uq_email_sender_identities_scope_default;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_sender_identities_scope_default
    ON email_sender_identities (COALESCE(tenant_id, 0), COALESCE(organization_id, 0), provider_config_id) WHERE is_default = true AND archived_at IS NULL;

DROP INDEX IF EXISTS uq_email_provider_configs_scope_default;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_provider_configs_scope_default
    ON email_provider_configs (COALESCE(tenant_id, 0), COALESCE(organization_id, 0)) WHERE is_default = true AND archived_at IS NULL;

ALTER TABLE email_sender_identities
    DROP CONSTRAINT IF EXISTS ck_email_sender_identities_organization_id_positive,
    DROP CONSTRAINT IF EXISTS ck_email_sender_identities_tenant_id_positive;
ALTER TABLE email_provider_configs
    DROP CONSTRAINT IF EXISTS ck_email_provider_configs_organization_id_positive,
    DROP CONSTRAINT IF EXISTS ck_email_provider_configs_tenant_id_positive;
ALTER TABLE email_idempotency_keys
    DROP CONSTRAINT IF EXISTS ck_email_idempotency_keys_organization_id_positive,
    DROP CONSTRAINT IF EXISTS ck_email_idempotency_keys_tenant_id_positive;
ALTER TABLE email_dlq_entries
    DROP CONSTRAINT IF EXISTS ck_email_dlq_entries_organization_id_positive,
    DROP CONSTRAINT IF EXISTS ck_email_dlq_entries_tenant_id_positive;
ALTER TABLE email_delivery_attempts
    DROP CONSTRAINT IF EXISTS ck_email_delivery_attempts_organization_id_positive,
    DROP CONSTRAINT IF EXISTS ck_email_delivery_attempts_tenant_id_positive;
ALTER TABLE email_outbox
    DROP CONSTRAINT IF EXISTS ck_email_outbox_organization_id_positive,
    DROP CONSTRAINT IF EXISTS ck_email_outbox_tenant_id_positive;
ALTER TABLE email_status_transitions
    DROP CONSTRAINT IF EXISTS ck_email_status_transitions_organization_id_positive,
    DROP CONSTRAINT IF EXISTS ck_email_status_transitions_tenant_id_positive;
ALTER TABLE email_recipients
    DROP CONSTRAINT IF EXISTS ck_email_recipients_organization_id_positive,
    DROP CONSTRAINT IF EXISTS ck_email_recipients_tenant_id_positive;
ALTER TABLE email_messages
    DROP CONSTRAINT IF EXISTS ck_email_messages_organization_id_positive,
    DROP CONSTRAINT IF EXISTS ck_email_messages_tenant_id_positive;
