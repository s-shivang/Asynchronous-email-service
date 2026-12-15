DELETE FROM email_provider_catalog WHERE provider_code = 'resend';

UPDATE email_provider_catalog
SET capabilities = '{"supportsWebhook": false, "supportsRecipientStatus": false, "supportsReconciliation": false, "supportsCustomMessageId": false, "supportsBulk": false}'::jsonb
WHERE provider_code = 'smtp';

UPDATE email_provider_catalog
SET capabilities = '{"supportsWebhook": true, "supportsRecipientStatus": false, "supportsReconciliation": false, "supportsCustomMessageId": true, "supportsBulk": false}'::jsonb
WHERE provider_code = 'test';
