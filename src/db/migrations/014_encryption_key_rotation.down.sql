ALTER TABLE email_provider_configs
    DROP CONSTRAINT IF EXISTS ck_email_provider_configs_webhook_secret_key_id_pairing;

DROP INDEX IF EXISTS ix_email_provider_configs_encryption_key_id;
DROP INDEX IF EXISTS ix_email_provider_configs_webhook_secret_key_id;

ALTER TABLE email_provider_configs
    DROP COLUMN IF EXISTS encryption_key_id,
    DROP COLUMN IF EXISTS webhook_secret_key_id;
