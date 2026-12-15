-- 004_provider_configs
-- Phase 4: provider registry, tenant/org-scoped provider credentials,
-- sender identities, and the durable "provider invocation marker" used by
-- reconciliation to tell a pre-provider-call crash (safely retryable) apart
-- from a during/after-provider-call crash (must become DELIVERY_UNKNOWN,
-- never auto-resent). See docs/phase-4-smtp-provider.md.
--
--   email_provider_catalog    global, not tenant-owned: which provider
--                             types this deployment of the SERVICE knows how
--                             to talk to (SMTP now; SES/Resend/SendGrid are
--                             future rows, not implemented in Phase 4)
--   email_provider_configs    tenant/org-scoped credentials + settings for
--                             one configured provider instance
--   email_sender_identities   tenant/org-scoped "From" identities, each tied
--                             to exactly one provider config
--
-- email_messages.provider_config_id / sender_identity_id already exist
-- (Phase 2) but were unvalidated FK-less columns because these tables did
-- not exist yet. This migration adds the FKs; Phase 4's executor validates
-- them again at EXECUTION time regardless (a historical row can predate a
-- config that was later archived/deleted-in-effect).

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_provider_catalog (
    id              BIGSERIAL PRIMARY KEY,
    provider_code   VARCHAR(20) NOT NULL UNIQUE,
    display_name    VARCHAR(100) NOT NULL,
    provider_type   VARCHAR(20) NOT NULL CHECK (provider_type IN ('SMTP', 'SES', 'RESEND', 'SENDGRID')),
    capabilities    JSONB NOT NULL DEFAULT '{}'::jsonb,
    active          BOOLEAN NOT NULL DEFAULT true,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS trg_email_provider_catalog_updated_at ON email_provider_catalog;
CREATE TRIGGER trg_email_provider_catalog_updated_at
    BEFORE UPDATE ON email_provider_catalog
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- Only SMTP is implemented in Phase 4. SES/Resend/SendGrid are intentionally
-- NOT seeded here -- adding a catalog row without an adapter would let a
-- provider config reference a provider_type the registry cannot serve.
INSERT INTO email_provider_catalog (provider_code, display_name, provider_type, capabilities, active)
VALUES (
    'smtp',
    'SMTP',
    'SMTP',
    '{"supportsWebhook": false, "supportsRecipientStatus": false, "supportsReconciliation": false, "supportsCustomMessageId": false, "supportsBulk": false}'::jsonb,
    true
)
ON CONFLICT (provider_code) DO NOTHING;

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_provider_configs (
    id                   BIGSERIAL PRIMARY KEY,
    tenant_id            BIGINT NOT NULL,
    organization_id      BIGINT NOT NULL,
    user_id              BIGINT NULL,
    actor_type           VARCHAR(20) NOT NULL DEFAULT 'SYSTEM'
                         CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),

    provider_catalog_id  BIGINT NOT NULL REFERENCES email_provider_catalog (id) ON DELETE RESTRICT,
    provider_code        VARCHAR(20) NOT NULL,

    display_name         VARCHAR(100) NOT NULL,
    -- AES-256-GCM envelope (src/security/credentialEncryption.js), JSON text.
    -- Never contains a plaintext password; the application never selects
    -- this column for anything other than execution-time decrypt.
    encrypted_config      TEXT NOT NULL,
    encryption_version    INTEGER NOT NULL DEFAULT 1,
    -- SHA-256 of the current secret, hex -- lets change-detection/logging
    -- reference "which secret" without ever touching plaintext or the
    -- ciphertext itself.
    secret_fingerprint    CHAR(64) NOT NULL,

    priority              INTEGER NOT NULL DEFAULT 100,
    active                BOOLEAN NOT NULL DEFAULT true,
    is_default            BOOLEAN NOT NULL DEFAULT false,

    last_tested_at        TIMESTAMPTZ NULL,
    last_test_status      VARCHAR(20) NULL CHECK (last_test_status IS NULL OR last_test_status IN ('CONNECTED', 'FAILED')),
    last_test_error_code  VARCHAR(64) NULL,

    archived_at           TIMESTAMPTZ NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_email_provider_configs_scope
    ON email_provider_configs (tenant_id, organization_id) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_email_provider_configs_scope_default
    ON email_provider_configs (tenant_id, organization_id) WHERE is_default = true AND archived_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_email_provider_configs_scope_priority
    ON email_provider_configs (tenant_id, organization_id, priority) WHERE active = true AND archived_at IS NULL;

DROP TRIGGER IF EXISTS trg_email_provider_configs_updated_at ON email_provider_configs;
CREATE TRIGGER trg_email_provider_configs_updated_at
    BEFORE UPDATE ON email_provider_configs
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

ALTER TABLE email_messages
    ADD CONSTRAINT fk_email_messages_provider_config
    FOREIGN KEY (provider_config_id) REFERENCES email_provider_configs (id) ON DELETE RESTRICT;

ALTER TABLE email_delivery_attempts
    ADD CONSTRAINT fk_email_delivery_attempts_provider_config
    FOREIGN KEY (provider_config_id) REFERENCES email_provider_configs (id) ON DELETE RESTRICT;

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_sender_identities (
    id                    BIGSERIAL PRIMARY KEY,
    tenant_id             BIGINT NOT NULL,
    organization_id       BIGINT NOT NULL,
    user_id               BIGINT NULL,
    actor_type            VARCHAR(20) NOT NULL DEFAULT 'SYSTEM'
                          CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),

    provider_config_id    BIGINT NOT NULL REFERENCES email_provider_configs (id) ON DELETE RESTRICT,

    display_name          VARCHAR(200) NOT NULL,
    email_address          VARCHAR(320) NOT NULL,
    normalized_email       VARCHAR(320) NOT NULL,
    domain                 VARCHAR(255) NOT NULL,

    -- SMTP V1: verification is manual/administrative (an operator asserts
    -- the mailbox/domain is theirs); there is no automated DNS/mailbox
    -- verification flow yet. VERIFIED here means "an operator marked it
    -- verified", never "the connection test succeeded" -- see
    -- docs/phase-4-smtp-provider.md "Sender verification honesty".
    verification_status    VARCHAR(20) NOT NULL DEFAULT 'UNVERIFIED'
                           CHECK (verification_status IN ('UNVERIFIED', 'PENDING', 'VERIFIED', 'FAILED')),

    active                 BOOLEAN NOT NULL DEFAULT true,
    is_default             BOOLEAN NOT NULL DEFAULT false,
    verified_at            TIMESTAMPTZ NULL,

    archived_at            TIMESTAMPTZ NULL,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_email_sender_identities_scope_address
    ON email_sender_identities (tenant_id, organization_id, provider_config_id, normalized_email) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_email_sender_identities_scope
    ON email_sender_identities (tenant_id, organization_id) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_email_sender_identities_scope_default
    ON email_sender_identities (tenant_id, organization_id, provider_config_id) WHERE is_default = true AND archived_at IS NULL;

DROP TRIGGER IF EXISTS trg_email_sender_identities_updated_at ON email_sender_identities;
CREATE TRIGGER trg_email_sender_identities_updated_at
    BEFORE UPDATE ON email_sender_identities
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

ALTER TABLE email_messages
    ADD CONSTRAINT fk_email_messages_sender_identity
    FOREIGN KEY (sender_identity_id) REFERENCES email_sender_identities (id) ON DELETE RESTRICT;

-- ---------------------------------------------------------------------------
-- Durable "provider invocation marker" (spec §46/§47): set in its own small
-- transaction IMMEDIATELY BEFORE the SMTP call, so reconciliation can prove
-- whether a provider call was ever attempted for the CURRENT PROCESSING
-- episode. NULL while claimed-but-not-yet-submitting (safe to recover as a
-- retry); non-NULL with no terminal outcome yet means the outcome of the
-- provider call is unknown (must become DELIVERY_UNKNOWN, never resent).
ALTER TABLE email_messages
    ADD COLUMN IF NOT EXISTS submission_started_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS ix_email_messages_processing_stale
    ON email_messages (updated_at) WHERE status = 'PROCESSING';
