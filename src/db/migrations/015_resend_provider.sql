-- Workstream 4 (real API provider + webhooks): registers "resend" in the
-- provider catalog -- the first API-based provider alongside SMTP -- and
-- migrates every existing catalog row's `capabilities` JSON to the new,
-- explicit capability-key model (provider.interface.js's ProviderCapabilities
-- typedef): supports_webhooks, supports_delivery_events, supports_complaints,
-- supports_bounces, supports_attachments, supports_custom_sender,
-- supports_message_id. Replaces the old ad-hoc key names (supportsWebhook,
-- supportsRecipientStatus, supportsReconciliation, supportsCustomMessageId,
-- supportsBulk), which were never consumed by any business logic (a pure
-- rename, not a behavior change).

-- 'resend' provider_type already allowed by migration 007's CHECK
-- constraint (SMTP, SES, RESEND, SENDGRID, TEST).
INSERT INTO email_provider_catalog (provider_code, display_name, provider_type, capabilities, active)
VALUES (
    'resend',
    'Resend',
    'RESEND',
    '{"supports_webhooks": true, "supports_delivery_events": true, "supports_complaints": true, "supports_bounces": true, "supports_attachments": true, "supports_custom_sender": true, "supports_message_id": true}'::jsonb,
    true
)
ON CONFLICT (provider_code) DO NOTHING;

UPDATE email_provider_catalog
SET capabilities = '{"supports_webhooks": false, "supports_delivery_events": false, "supports_complaints": false, "supports_bounces": false, "supports_attachments": true, "supports_custom_sender": true, "supports_message_id": true}'::jsonb
WHERE provider_code = 'smtp';

UPDATE email_provider_catalog
SET capabilities = '{"supports_webhooks": true, "supports_delivery_events": true, "supports_complaints": true, "supports_bounces": true, "supports_attachments": true, "supports_custom_sender": true, "supports_message_id": true}'::jsonb
WHERE provider_code = 'test';
