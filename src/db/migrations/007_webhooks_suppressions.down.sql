-- 007_webhooks_suppressions (down)
DROP TRIGGER IF EXISTS trg_email_suppressions_updated_at ON email_suppressions;
DROP TABLE IF EXISTS email_suppressions;

DROP TRIGGER IF EXISTS trg_email_webhook_events_updated_at ON email_webhook_events;
DROP TABLE IF EXISTS email_webhook_events;

DELETE FROM email_provider_catalog WHERE provider_code = 'test';

ALTER TABLE email_provider_catalog DROP CONSTRAINT IF EXISTS email_provider_catalog_provider_type_check;
ALTER TABLE email_provider_catalog ADD CONSTRAINT email_provider_catalog_provider_type_check
    CHECK (provider_type IN ('SMTP', 'SES', 'RESEND', 'SENDGRID'));

ALTER TABLE email_provider_configs
    DROP COLUMN IF EXISTS webhook_secret_encrypted,
    DROP COLUMN IF EXISTS webhook_secret_fingerprint;

ALTER TABLE email_recipients
    DROP COLUMN IF EXISTS complained_at,
    DROP COLUMN IF EXISTS last_webhook_event_at;
