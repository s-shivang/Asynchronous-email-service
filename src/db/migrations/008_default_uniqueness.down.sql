DROP INDEX IF EXISTS uq_email_sender_identities_scope_default;
CREATE INDEX IF NOT EXISTS ix_email_sender_identities_scope_default
    ON email_sender_identities (tenant_id, organization_id, provider_config_id) WHERE is_default = true AND archived_at IS NULL;

DROP INDEX IF EXISTS uq_email_provider_configs_scope_default;
CREATE INDEX IF NOT EXISTS ix_email_provider_configs_scope_default
    ON email_provider_configs (tenant_id, organization_id) WHERE is_default = true AND archived_at IS NULL;
