-- Reverts to migrations 002/003/004/008's exact original shapes. Assumes no
-- PLATFORM-scoped (NULL tenant_id/organization_id) rows exist at the time
-- this runs -- same caveat already documented for migrations 008/009's down
-- scripts: restoring a NOT NULL/uniqueness constraint that current data
-- would violate fails loudly (a real constraint-violation error), never
-- silently corrupts data.
DROP INDEX IF EXISTS uq_email_sender_identities_scope_address;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_sender_identities_scope_address
    ON email_sender_identities (tenant_id, organization_id, provider_config_id, normalized_email) WHERE archived_at IS NULL;

DROP INDEX IF EXISTS uq_email_sender_identities_scope_default;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_sender_identities_scope_default
    ON email_sender_identities (tenant_id, organization_id, provider_config_id) WHERE is_default = true AND archived_at IS NULL;
ALTER TABLE email_sender_identities DROP CONSTRAINT IF EXISTS ck_email_sender_identities_scope;
ALTER TABLE email_sender_identities ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE email_sender_identities ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE email_sender_identities DROP COLUMN IF EXISTS scope_type;

DROP INDEX IF EXISTS uq_email_provider_configs_scope_default;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_provider_configs_scope_default
    ON email_provider_configs (tenant_id, organization_id) WHERE is_default = true AND archived_at IS NULL;
ALTER TABLE email_provider_configs DROP CONSTRAINT IF EXISTS ck_email_provider_configs_scope;
ALTER TABLE email_provider_configs ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE email_provider_configs ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE email_provider_configs DROP COLUMN IF EXISTS scope_type;

DROP INDEX IF EXISTS uq_email_idempotency_keys_scope;
ALTER TABLE email_idempotency_keys ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE email_idempotency_keys ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE email_idempotency_keys
    ADD CONSTRAINT email_idempotency_keys_tenant_id_organization_id_idempotenc_key UNIQUE (tenant_id, organization_id, idempotency_key);

ALTER TABLE email_dlq_entries ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE email_dlq_entries ALTER COLUMN organization_id SET NOT NULL;

ALTER TABLE email_delivery_attempts ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE email_delivery_attempts ALTER COLUMN organization_id SET NOT NULL;

ALTER TABLE email_outbox ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE email_outbox ALTER COLUMN organization_id SET NOT NULL;

ALTER TABLE email_status_transitions ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE email_status_transitions ALTER COLUMN organization_id SET NOT NULL;

ALTER TABLE email_recipients ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE email_recipients ALTER COLUMN organization_id SET NOT NULL;

ALTER TABLE email_messages DROP CONSTRAINT IF EXISTS ck_email_messages_scope;
ALTER TABLE email_messages ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE email_messages ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE email_messages DROP COLUMN IF EXISTS scope_type;
