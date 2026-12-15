-- Phase 13 hardening: migration 004 created ix_email_provider_configs_scope_default
-- and ix_email_sender_identities_scope_default as ORDINARY (non-unique)
-- partial indexes -- "at most one default per scope" was only ever an
-- application-level invariant (providerConfig.service.js/senderIdentity.service.js
-- clearing every other default inside the same transaction after setting a
-- new one), never enforced by the database itself. Two concurrent
-- "set is_default:true" requests for the same (tenant, organization) could
-- both commit, leaving more than one row marked default -- a real,
-- production-relevant race, not a theoretical one, since provider/sender
-- selection logic (Phase 4 spec's "explicit id -> default -> priority
-- fallback") assumes exactly zero or one default per scope.
--
-- Migration 004 is already deployed and frozen -- per project convention,
-- never edited after the fact. This migration REPLACES the two ordinary
-- indexes with UNIQUE ones carrying the identical predicate, so existing
-- query plans relying on them are unaffected; only the uniqueness guarantee
-- is new.
--
-- Production deployment note: if a database somehow already has more than
-- one default row for the same scope (only possible if the race this
-- migration fixes has already been hit), CREATE UNIQUE INDEX below will fail
-- with a duplicate-key error rather than corrupt data -- run this query
-- first in any environment with real history and resolve any duplicates it
-- reports before applying this migration:
--   SELECT tenant_id, organization_id, count(*) FROM email_provider_configs
--     WHERE is_default AND archived_at IS NULL GROUP BY 1,2 HAVING count(*) > 1;
--   SELECT tenant_id, organization_id, provider_config_id, count(*) FROM email_sender_identities
--     WHERE is_default AND archived_at IS NULL GROUP BY 1,2,3 HAVING count(*) > 1;

DROP INDEX IF EXISTS ix_email_provider_configs_scope_default;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_provider_configs_scope_default
    ON email_provider_configs (tenant_id, organization_id) WHERE is_default = true AND archived_at IS NULL;

DROP INDEX IF EXISTS ix_email_sender_identities_scope_default;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_sender_identities_scope_default
    ON email_sender_identities (tenant_id, organization_id, provider_config_id) WHERE is_default = true AND archived_at IS NULL;
