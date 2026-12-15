-- 007_webhooks_suppressions
-- Phase 10: provider webhook ingestion, durable raw-event storage, delivery
-- feedback normalization, and recipient suppression.
--
--   email_webhook_events    one row per durably-persisted inbound webhook
--                           event, BEFORE any business-logic processing
--                           happens (spec "store before processing")
--   email_suppressions      tenant/org-scoped "do not send to this address"
--                           list, created automatically (hard bounce,
--                           complaint) or manually (admin action)
--
-- Deviation from docs/architecture.md's Phase-0 draft note ("Webhooks
-- (/webhooks/email/:provider) carry no internal token; ... matched to a
-- tenant/org only through provider_message_id"): that line predates Phase
-- 4-9's actual per-tenant provider_config model and was never implemented.
-- This phase's own spec (§4/§53) instead requires the webhook URL to name
-- the exact provider_config_id so ownership (tenant_id/organization_id) is
-- resolved from a real, specific row BEFORE any body parsing -- essential
-- for signature verification, which needs to know WHICH tenant's webhook
-- secret to check against. docs/architecture.md is updated accordingly (see
-- its own changelog note) rather than silently diverging from it.
--
-- Every status value email_messages/email_recipients need for Phase 10
-- (DELIVERED, BOUNCED, COMPLAINED, SUPPRESSED) was already added to their
-- CHECK constraints in migration 002 -- Phase 4 simply never set them. No
-- ALTER to those enums is needed here.

-- ---------------------------------------------------------------------------
-- Webhook verification secret storage (spec §54): encrypted at rest using
-- the SAME AES-256-GCM envelope credentialEncryption.js already provides for
-- SMTP passwords (Phase 4) -- a separate column from encrypted_config since a
-- webhook secret rotates independently of send credentials and not every
-- provider config has one (SMTP never will).
ALTER TABLE email_provider_configs
    ADD COLUMN IF NOT EXISTS webhook_secret_encrypted TEXT NULL,
    ADD COLUMN IF NOT EXISTS webhook_secret_fingerprint CHAR(64) NULL;

-- Extend the frozen provider_type enum additively with 'TEST' -- a
-- deterministic, dev/test-only webhook-capable adapter (spec §7/§62: "a
-- controlled internal TEST provider/event fixture is acceptable... this must
-- be dev/test only"). provider.webhookRegistry.js refuses to resolve this
-- adapter at all when NODE_ENV=production, regardless of what rows exist
-- here -- the code-level guarantee, not just this being unseeded, is what
-- actually keeps it out of production (see that file's own comment).
ALTER TABLE email_provider_catalog DROP CONSTRAINT IF EXISTS email_provider_catalog_provider_type_check;
ALTER TABLE email_provider_catalog ADD CONSTRAINT email_provider_catalog_provider_type_check
    CHECK (provider_type IN ('SMTP', 'SES', 'RESEND', 'SENDGRID', 'TEST'));

INSERT INTO email_provider_catalog (provider_code, display_name, provider_type, capabilities, active)
VALUES (
    'test',
    'Deterministic Test Webhook Provider (dev/test only)',
    'TEST',
    '{"supportsWebhook": true, "supportsRecipientStatus": false, "supportsReconciliation": false, "supportsCustomMessageId": true, "supportsBulk": false}'::jsonb,
    true
)
ON CONFLICT (provider_code) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Delivery-feedback tracking on email_recipients (spec §25-27 state machine).
-- `complained_at` is new (accepted_at/delivered_at/bounced_at/failed_at
-- already existed, migration 002) -- a complaint has no home in the
-- existing per-status timestamp set. `last_webhook_event_at` is the single
-- precedence reference used for out-of-order rejection
-- (webhooks/deliveryStateMachine.js): a new event only mutates recipient
-- status if its own occurred_at is not older than this column's current
-- value, regardless of which normalized type either event is -- this is
-- deliberately simpler than tracking one timestamp per status.
ALTER TABLE email_recipients
    ADD COLUMN IF NOT EXISTS complained_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS last_webhook_event_at TIMESTAMPTZ NULL;

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_webhook_events (
    id                      BIGSERIAL PRIMARY KEY,

    provider_code           VARCHAR(20) NOT NULL,
    provider_config_id      BIGINT NOT NULL REFERENCES email_provider_configs (id) ON DELETE RESTRICT,
    tenant_id               BIGINT NOT NULL,
    organization_id         BIGINT NOT NULL,

    -- Idempotency (spec §11): provider's own event id when available, else a
    -- deterministic fingerprint derived from immutable event fields
    -- (webhookIdempotency.js#fingerprintEvent) -- ALWAYS populated, so the
    -- uniqueness constraint below is unconditional, never "unique only when
    -- external_event_id happens to be present".
    external_event_id      VARCHAR(255) NULL,
    fingerprint             CHAR(64) NOT NULL,

    external_message_id    VARCHAR(255) NULL,
    event_type              VARCHAR(60) NOT NULL,
    normalized_type          VARCHAR(20) NOT NULL
                             CHECK (normalized_type IN ('DELIVERED', 'BOUNCED', 'COMPLAINED', 'DEFERRED', 'UNKNOWN')),
    bounce_classification    VARCHAR(20) NULL
                             CHECK (bounce_classification IS NULL OR bounce_classification IN ('HARD_BOUNCE', 'SOFT_BOUNCE')),
    recipient_email          VARCHAR(320) NULL,

    -- Resolved match (spec §23-24) -- both NULL until/unless a local message
    -- is found; an UNMATCHED event keeps these NULL forever, never guessed.
    email_id                 BIGINT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    recipient_id              BIGINT NULL REFERENCES email_recipients (id) ON DELETE RESTRICT,

    occurred_at               TIMESTAMPTZ NULL,
    received_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    verified                  BOOLEAN NOT NULL DEFAULT false,

    processing_status         VARCHAR(20) NOT NULL DEFAULT 'RECEIVED'
                              CHECK (processing_status IN ('RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED', 'UNMATCHED')),
    processed_at              TIMESTAMPTZ NULL,
    processing_attempts       INTEGER NOT NULL DEFAULT 0,
    next_attempt_at           TIMESTAMPTZ NULL,
    failure_reason            TEXT NULL,

    -- Bounded, redacted (spec §10): never Authorization/signing-secret/
    -- cookie values -- enforced at the ingestion controller, not here.
    payload                   JSONB NOT NULL,
    headers_safe              JSONB NOT NULL DEFAULT '{}'::jsonb,

    actor_type                VARCHAR(20) NOT NULL DEFAULT 'WEBHOOK'
                              CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),

    created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- The idempotency key (spec §11-12): same provider config + same
    -- fingerprint = the exact same logical event, no matter how many times
    -- the provider retries delivery.
    UNIQUE (provider_config_id, fingerprint)
);

CREATE INDEX IF NOT EXISTS ix_email_webhook_events_processing
    ON email_webhook_events (processing_status, received_at) WHERE processing_status IN ('RECEIVED', 'FAILED');
CREATE INDEX IF NOT EXISTS ix_email_webhook_events_external_message
    ON email_webhook_events (external_message_id) WHERE external_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_email_webhook_events_scope_received
    ON email_webhook_events (tenant_id, organization_id, received_at DESC);
CREATE INDEX IF NOT EXISTS ix_email_webhook_events_email
    ON email_webhook_events (email_id) WHERE email_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_email_webhook_events_updated_at ON email_webhook_events;
CREATE TRIGGER trg_email_webhook_events_updated_at
    BEFORE UPDATE ON email_webhook_events
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- ---------------------------------------------------------------------------
-- email_suppressions.reason uses the FROZEN enum from docs/architecture.md
-- §5 (recorded there since Phase 0, first actually created here):
-- BOUNCE | COMPLAINT | MANUAL | BLOCKED | UNSUBSCRIBED | POLICY. Phase 10
-- only ever writes BOUNCE (hard bounce), COMPLAINT, and MANUAL -- BLOCKED/
-- UNSUBSCRIBED/POLICY are reserved for future use (e.g. a configurable soft-
-- bounce-threshold policy), deliberately never written by this phase (spec
-- §15: soft bounces do not auto-suppress).
CREATE TABLE IF NOT EXISTS email_suppressions (
    id                    BIGSERIAL PRIMARY KEY,
    tenant_id             BIGINT NOT NULL,
    organization_id       BIGINT NOT NULL,

    normalized_email      VARCHAR(320) NOT NULL,
    email_hash            CHAR(64) NOT NULL,

    reason                VARCHAR(20) NOT NULL
                          CHECK (reason IN ('BOUNCE', 'COMPLAINT', 'MANUAL', 'BLOCKED', 'UNSUBSCRIBED', 'POLICY')),
    source                VARCHAR(40) NOT NULL,
    note                  TEXT NULL,

    active                BOOLEAN NOT NULL DEFAULT true,

    -- Evidence (all optional -- a MANUAL suppression has none of these).
    email_id              BIGINT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    recipient_id          BIGINT NULL REFERENCES email_recipients (id) ON DELETE RESTRICT,
    webhook_event_id      BIGINT NULL REFERENCES email_webhook_events (id) ON DELETE RESTRICT,
    provider_config_id    BIGINT NULL REFERENCES email_provider_configs (id) ON DELETE RESTRICT,

    expires_at            TIMESTAMPTZ NULL,

    created_by_user_id    BIGINT NULL,
    actor_type            VARCHAR(20) NOT NULL
                          CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),

    -- Release is NOT delete (spec §38): the row stays, these columns record
    -- what happened. A later re-suppression (spec §39) inserts a NEW row --
    -- the partial-unique index below only ever constrains ACTIVE rows, so
    -- history is never overwritten.
    released_at           TIMESTAMPTZ NULL,
    released_by_user_id   BIGINT NULL,
    release_reason        TEXT NULL,

    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- At most one ACTIVE suppression per address per tenant/org (spec §17) --
-- never a fake cross-tenant suppression, and never two simultaneously-active
-- rows for the same address that would make "is this address suppressed" ambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_suppressions_scope_email_active
    ON email_suppressions (tenant_id, organization_id, normalized_email) WHERE active;
CREATE INDEX IF NOT EXISTS ix_email_suppressions_scope_reason
    ON email_suppressions (tenant_id, organization_id, reason);
CREATE INDEX IF NOT EXISTS ix_email_suppressions_scope_active
    ON email_suppressions (tenant_id, organization_id, active);

DROP TRIGGER IF EXISTS trg_email_suppressions_updated_at ON email_suppressions;
CREATE TRIGGER trg_email_suppressions_updated_at
    BEFORE UPDATE ON email_suppressions
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();
