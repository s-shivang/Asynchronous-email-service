-- Phase 13 (general per-tenant rate limiting, Layer B): per-provider send
-- throttling, so a fast admission layer (Layer A) can never overwhelm a
-- single SMTP account even when many tenants/organizations legitimately
-- share it. Both columns are nullable and mean "no limit" when NULL --
-- opt-in per provider config, no behavior change for any existing config
-- until an operator sets one.
ALTER TABLE email_provider_configs
    ADD COLUMN IF NOT EXISTS max_concurrency INTEGER NULL,
    ADD COLUMN IF NOT EXISTS max_per_minute  INTEGER NULL;

ALTER TABLE email_provider_configs
    ADD CONSTRAINT chk_email_provider_configs_max_concurrency_positive CHECK (max_concurrency IS NULL OR max_concurrency > 0),
    ADD CONSTRAINT chk_email_provider_configs_max_per_minute_positive CHECK (max_per_minute IS NULL OR max_per_minute > 0);
