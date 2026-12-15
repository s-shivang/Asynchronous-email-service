-- 004_provider_configs (down)
DROP INDEX IF EXISTS ix_email_messages_processing_stale;
ALTER TABLE email_messages DROP COLUMN IF EXISTS submission_started_at;

ALTER TABLE email_messages DROP CONSTRAINT IF EXISTS fk_email_messages_sender_identity;
DROP TABLE IF EXISTS email_sender_identities;

ALTER TABLE email_messages DROP CONSTRAINT IF EXISTS fk_email_messages_provider_config;
ALTER TABLE email_delivery_attempts DROP CONSTRAINT IF EXISTS fk_email_delivery_attempts_provider_config;
DROP TABLE IF EXISTS email_provider_configs;

DROP TABLE IF EXISTS email_provider_catalog;
