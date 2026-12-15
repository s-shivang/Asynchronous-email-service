-- Phase 15 (Workstream 2, Platform/System Email). Product decision:
-- introduce a REAL platform scope, never a fake tenant (spec: "Don't create
-- tenant_id = 1, organization_id = 1 as a fake platform tenant").
--
--   scope_type = 'TENANT_ORG' -> tenant_id NOT NULL, organization_id NOT NULL (unchanged, existing behavior)
--   scope_type = 'PLATFORM'   -> tenant_id NULL,     organization_id NULL     (genuine Triostack system messages)
--
-- Same CHECK-constraint discriminator pattern migration 006 already
-- established for email_templates/email_layouts (PLATFORM/TENANT/ORGANIZATION
-- there; TENANT_ORG/PLATFORM here -- this table never had a hierarchy, so
-- there is no separate TENANT-only scope to distinguish).
--
-- email_messages is the only row that carries an explicit scope_type column;
-- its direct children (recipients, status transitions, outbox, delivery
-- attempts, DLQ, idempotency reservations) only need nullable tenant_id/
-- organization_id -- their scope is inherited from the parent row, so a
-- second explicit discriminator there would be redundant. Every affected
-- repository query already moved from `tenant_id = $n` to
-- `tenant_id IS NOT DISTINCT FROM $n` (NULL-safe equality) for exactly this
-- reason -- see the repository files themselves.

-- ---------------------------------------------------------------------------
ALTER TABLE email_messages
    ADD COLUMN IF NOT EXISTS scope_type VARCHAR(20) NOT NULL DEFAULT 'TENANT_ORG' CHECK (scope_type IN ('TENANT_ORG', 'PLATFORM'));
ALTER TABLE email_messages ALTER COLUMN tenant_id DROP NOT NULL;
ALTER TABLE email_messages ALTER COLUMN organization_id DROP NOT NULL;
ALTER TABLE email_messages
    ADD CONSTRAINT ck_email_messages_scope CHECK (
        (scope_type = 'TENANT_ORG' AND tenant_id IS NOT NULL AND organization_id IS NOT NULL) OR
        (scope_type = 'PLATFORM'   AND tenant_id IS NULL     AND organization_id IS NULL)
    );

-- ---------------------------------------------------------------------------
-- Direct children of email_messages: nullable tenant/org only.
ALTER TABLE email_recipients ALTER COLUMN tenant_id DROP NOT NULL;
ALTER TABLE email_recipients ALTER COLUMN organization_id DROP NOT NULL;

ALTER TABLE email_status_transitions ALTER COLUMN tenant_id DROP NOT NULL;
ALTER TABLE email_status_transitions ALTER COLUMN organization_id DROP NOT NULL;

ALTER TABLE email_outbox ALTER COLUMN tenant_id DROP NOT NULL;
ALTER TABLE email_outbox ALTER COLUMN organization_id DROP NOT NULL;

ALTER TABLE email_delivery_attempts ALTER COLUMN tenant_id DROP NOT NULL;
ALTER TABLE email_delivery_attempts ALTER COLUMN organization_id DROP NOT NULL;

ALTER TABLE email_dlq_entries ALTER COLUMN tenant_id DROP NOT NULL;
ALTER TABLE email_dlq_entries ALTER COLUMN organization_id DROP NOT NULL;

-- ---------------------------------------------------------------------------
-- Idempotency: migration 002's plain `UNIQUE (tenant_id, organization_id,
-- idempotency_key)` never matches NULL against NULL (standard SQL), so two
-- concurrent identical PLATFORM requests would silently both succeed instead
-- of colliding. Replaced with a COALESCE expression index -- the exact
-- pattern migration 006 already uses for uq_email_templates_scope_code --
-- which treats every PLATFORM reservation's (NULL, NULL) as the comparable
-- value (0, 0) for uniqueness purposes only (never stored, never returned).
ALTER TABLE email_idempotency_keys
    DROP CONSTRAINT email_idempotency_keys_tenant_id_organization_id_idempotenc_key;
ALTER TABLE email_idempotency_keys ALTER COLUMN tenant_id DROP NOT NULL;
ALTER TABLE email_idempotency_keys ALTER COLUMN organization_id DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_idempotency_keys_scope
    ON email_idempotency_keys (COALESCE(tenant_id, 0), COALESCE(organization_id, 0), idempotency_key);

-- ---------------------------------------------------------------------------
-- Provider configs: a genuine PLATFORM-scoped provider config is how
-- Triostack's own system mail (password reset, OTP, ...) actually gets sent
-- -- resolved the same way a tenant's provider is, just with tenant_id =
-- organization_id = NULL.
ALTER TABLE email_provider_configs
    ADD COLUMN IF NOT EXISTS scope_type VARCHAR(20) NOT NULL DEFAULT 'TENANT_ORG' CHECK (scope_type IN ('TENANT_ORG', 'PLATFORM'));
ALTER TABLE email_provider_configs ALTER COLUMN tenant_id DROP NOT NULL;
ALTER TABLE email_provider_configs ALTER COLUMN organization_id DROP NOT NULL;
ALTER TABLE email_provider_configs
    ADD CONSTRAINT ck_email_provider_configs_scope CHECK (
        (scope_type = 'TENANT_ORG' AND tenant_id IS NOT NULL AND organization_id IS NOT NULL) OR
        (scope_type = 'PLATFORM'   AND tenant_id IS NULL     AND organization_id IS NULL)
    );

-- Migration 008 made "at most one default per scope" a real UNIQUE index,
-- but (tenant_id, organization_id) alone has the same NULL-blind gap as
-- idempotency above -- replaced with the same COALESCE pattern so it also
-- governs "at most one PLATFORM default".
DROP INDEX IF EXISTS uq_email_provider_configs_scope_default;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_provider_configs_scope_default
    ON email_provider_configs (COALESCE(tenant_id, 0), COALESCE(organization_id, 0)) WHERE is_default = true AND archived_at IS NULL;

-- ---------------------------------------------------------------------------
ALTER TABLE email_sender_identities
    ADD COLUMN IF NOT EXISTS scope_type VARCHAR(20) NOT NULL DEFAULT 'TENANT_ORG' CHECK (scope_type IN ('TENANT_ORG', 'PLATFORM'));
ALTER TABLE email_sender_identities ALTER COLUMN tenant_id DROP NOT NULL;
ALTER TABLE email_sender_identities ALTER COLUMN organization_id DROP NOT NULL;
ALTER TABLE email_sender_identities
    ADD CONSTRAINT ck_email_sender_identities_scope CHECK (
        (scope_type = 'TENANT_ORG' AND tenant_id IS NOT NULL AND organization_id IS NOT NULL) OR
        (scope_type = 'PLATFORM'   AND tenant_id IS NULL     AND organization_id IS NULL)
    );

DROP INDEX IF EXISTS uq_email_sender_identities_scope_default;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_sender_identities_scope_default
    ON email_sender_identities (COALESCE(tenant_id, 0), COALESCE(organization_id, 0), provider_config_id) WHERE is_default = true AND archived_at IS NULL;

DROP INDEX IF EXISTS uq_email_sender_identities_scope_address;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_sender_identities_scope_address
    ON email_sender_identities (COALESCE(tenant_id, 0), COALESCE(organization_id, 0), provider_config_id, normalized_email) WHERE archived_at IS NULL;
