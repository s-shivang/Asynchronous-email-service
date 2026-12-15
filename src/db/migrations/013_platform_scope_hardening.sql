-- Phase 15 follow-up (review): four hardening items on the Workstream 2
-- platform/system-email scope model.
--
-- 1. Guarantee tenant_id/organization_id can never be 0 -- the COALESCE(...,
--    0) sentinel used by migration 012's expression indexes is only safe as
--    long as 0 can never be legitimate data (the application layer already
--    guarantees this via internalHeaders.js's BIGINT_RE, ^[1-9][0-9]*$, but
--    that is an app-layer guarantee, not a database one -- a raw SQL
--    mistake or a future direct-insert code path could otherwise silently
--    corrupt the domain separation the sentinel depends on).
-- 2. Where a table already carries an explicit scope_type column, make the
--    domain separation EXPLICIT in the index shape (scope_type,
--    COALESCE(tenant_id, 0), COALESCE(organization_id, 0), ...) rather than
--    relying purely on the null-vs-0 representation to carry that meaning.
-- 3. A DB-level trigger enforcing "a child row's scope can never drift from
--    its parent email_messages row's scope" -- composite foreign keys
--    cannot express this here (MATCH SIMPLE/FULL both skip validation
--    entirely once ALL of a child's FK columns are NULL, which is exactly
--    the PLATFORM case this needs to protect), so this uses a trigger
--    instead, the same tool Postgres itself expects for constraints across
--    NULL-carrying composite keys.

-- ---------------------------------------------------------------------------
-- 1 & 2: positive-id guarantees.
ALTER TABLE email_messages
    ADD CONSTRAINT ck_email_messages_tenant_id_positive CHECK (tenant_id IS NULL OR tenant_id > 0),
    ADD CONSTRAINT ck_email_messages_organization_id_positive CHECK (organization_id IS NULL OR organization_id > 0);
ALTER TABLE email_recipients
    ADD CONSTRAINT ck_email_recipients_tenant_id_positive CHECK (tenant_id IS NULL OR tenant_id > 0),
    ADD CONSTRAINT ck_email_recipients_organization_id_positive CHECK (organization_id IS NULL OR organization_id > 0);
ALTER TABLE email_status_transitions
    ADD CONSTRAINT ck_email_status_transitions_tenant_id_positive CHECK (tenant_id IS NULL OR tenant_id > 0),
    ADD CONSTRAINT ck_email_status_transitions_organization_id_positive CHECK (organization_id IS NULL OR organization_id > 0);
ALTER TABLE email_outbox
    ADD CONSTRAINT ck_email_outbox_tenant_id_positive CHECK (tenant_id IS NULL OR tenant_id > 0),
    ADD CONSTRAINT ck_email_outbox_organization_id_positive CHECK (organization_id IS NULL OR organization_id > 0);
ALTER TABLE email_delivery_attempts
    ADD CONSTRAINT ck_email_delivery_attempts_tenant_id_positive CHECK (tenant_id IS NULL OR tenant_id > 0),
    ADD CONSTRAINT ck_email_delivery_attempts_organization_id_positive CHECK (organization_id IS NULL OR organization_id > 0);
ALTER TABLE email_dlq_entries
    ADD CONSTRAINT ck_email_dlq_entries_tenant_id_positive CHECK (tenant_id IS NULL OR tenant_id > 0),
    ADD CONSTRAINT ck_email_dlq_entries_organization_id_positive CHECK (organization_id IS NULL OR organization_id > 0);
ALTER TABLE email_idempotency_keys
    ADD CONSTRAINT ck_email_idempotency_keys_tenant_id_positive CHECK (tenant_id IS NULL OR tenant_id > 0),
    ADD CONSTRAINT ck_email_idempotency_keys_organization_id_positive CHECK (organization_id IS NULL OR organization_id > 0);
ALTER TABLE email_provider_configs
    ADD CONSTRAINT ck_email_provider_configs_tenant_id_positive CHECK (tenant_id IS NULL OR tenant_id > 0),
    ADD CONSTRAINT ck_email_provider_configs_organization_id_positive CHECK (organization_id IS NULL OR organization_id > 0);
ALTER TABLE email_sender_identities
    ADD CONSTRAINT ck_email_sender_identities_tenant_id_positive CHECK (tenant_id IS NULL OR tenant_id > 0),
    ADD CONSTRAINT ck_email_sender_identities_organization_id_positive CHECK (organization_id IS NULL OR organization_id > 0);

-- ---------------------------------------------------------------------------
-- 2: make scope_type explicit in the uniqueness shape for the two tables
-- that already carry it (email_provider_configs, email_sender_identities).
-- email_idempotency_keys has no scope_type column of its own (its scope is
-- fully determined by tenant_id's nullity, with no independent meaning to
-- separate) so its migration-012 COALESCE index is left as-is.
DROP INDEX IF EXISTS uq_email_provider_configs_scope_default;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_provider_configs_scope_default
    ON email_provider_configs (scope_type, COALESCE(tenant_id, 0), COALESCE(organization_id, 0))
    WHERE is_default = true AND archived_at IS NULL;

DROP INDEX IF EXISTS uq_email_sender_identities_scope_default;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_sender_identities_scope_default
    ON email_sender_identities (scope_type, COALESCE(tenant_id, 0), COALESCE(organization_id, 0), provider_config_id)
    WHERE is_default = true AND archived_at IS NULL;

DROP INDEX IF EXISTS uq_email_sender_identities_scope_address;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_sender_identities_scope_address
    ON email_sender_identities (scope_type, COALESCE(tenant_id, 0), COALESCE(organization_id, 0), provider_config_id, normalized_email)
    WHERE archived_at IS NULL;

-- ---------------------------------------------------------------------------
-- 3: child.scope must never drift from email_messages.scope. Fires on every
-- INSERT and on any UPDATE that touches email_id/tenant_id/organization_id
-- (in practice, application code never updates these after insert, but the
-- trigger does not rely on that -- it re-validates whenever they could have
-- changed). email_idempotency_keys.email_id is nullable (only set later, by
-- attachEmail) so its trigger skips validation until an email_id exists.
CREATE OR REPLACE FUNCTION email_child_scope_matches_parent()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    parent_tenant_id BIGINT;
    parent_organization_id BIGINT;
BEGIN
    IF NEW.email_id IS NULL THEN
        RETURN NEW;
    END IF;

    SELECT tenant_id, organization_id INTO parent_tenant_id, parent_organization_id
    FROM email_messages WHERE id = NEW.email_id;

    IF NOT FOUND THEN
        -- The email_id FK itself already enforces existence; this branch is
        -- unreachable in practice but fails closed rather than silently
        -- passing if it is ever reached.
        RAISE EXCEPTION '% : email_id % does not reference an existing email_messages row', TG_TABLE_NAME, NEW.email_id;
    END IF;

    IF NEW.tenant_id IS DISTINCT FROM parent_tenant_id OR NEW.organization_id IS DISTINCT FROM parent_organization_id THEN
        RAISE EXCEPTION '% : scope (tenant_id=%, organization_id=%) does not match parent email_messages % scope (tenant_id=%, organization_id=%)',
            TG_TABLE_NAME, NEW.tenant_id, NEW.organization_id, NEW.email_id, parent_tenant_id, parent_organization_id
            USING ERRCODE = '23514'; -- check_violation
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_email_recipients_scope_matches_parent ON email_recipients;
CREATE TRIGGER trg_email_recipients_scope_matches_parent
    BEFORE INSERT OR UPDATE OF email_id, tenant_id, organization_id ON email_recipients
    FOR EACH ROW EXECUTE FUNCTION email_child_scope_matches_parent();

DROP TRIGGER IF EXISTS trg_email_status_transitions_scope_matches_parent ON email_status_transitions;
CREATE TRIGGER trg_email_status_transitions_scope_matches_parent
    BEFORE INSERT OR UPDATE OF email_id, tenant_id, organization_id ON email_status_transitions
    FOR EACH ROW EXECUTE FUNCTION email_child_scope_matches_parent();

DROP TRIGGER IF EXISTS trg_email_outbox_scope_matches_parent ON email_outbox;
CREATE TRIGGER trg_email_outbox_scope_matches_parent
    BEFORE INSERT OR UPDATE OF email_id, tenant_id, organization_id ON email_outbox
    FOR EACH ROW EXECUTE FUNCTION email_child_scope_matches_parent();

DROP TRIGGER IF EXISTS trg_email_delivery_attempts_scope_matches_parent ON email_delivery_attempts;
CREATE TRIGGER trg_email_delivery_attempts_scope_matches_parent
    BEFORE INSERT OR UPDATE OF email_id, tenant_id, organization_id ON email_delivery_attempts
    FOR EACH ROW EXECUTE FUNCTION email_child_scope_matches_parent();

DROP TRIGGER IF EXISTS trg_email_dlq_entries_scope_matches_parent ON email_dlq_entries;
CREATE TRIGGER trg_email_dlq_entries_scope_matches_parent
    BEFORE INSERT OR UPDATE OF email_id, tenant_id, organization_id ON email_dlq_entries
    FOR EACH ROW EXECUTE FUNCTION email_child_scope_matches_parent();

DROP TRIGGER IF EXISTS trg_email_idempotency_keys_scope_matches_parent ON email_idempotency_keys;
CREATE TRIGGER trg_email_idempotency_keys_scope_matches_parent
    BEFORE INSERT OR UPDATE OF email_id, tenant_id, organization_id ON email_idempotency_keys
    FOR EACH ROW EXECUTE FUNCTION email_child_scope_matches_parent();
