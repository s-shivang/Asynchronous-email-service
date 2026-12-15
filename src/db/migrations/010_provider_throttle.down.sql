ALTER TABLE email_provider_configs
    DROP CONSTRAINT IF EXISTS chk_email_provider_configs_max_per_minute_positive,
    DROP CONSTRAINT IF EXISTS chk_email_provider_configs_max_concurrency_positive,
    DROP COLUMN IF EXISTS max_per_minute,
    DROP COLUMN IF EXISTS max_concurrency;
