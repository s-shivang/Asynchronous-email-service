-- Phase 13 hardening (review finding: "idempotency TTL never enforced/
-- cleaned"). Idempotency reservations are now expiry-aware (see
-- idempotency.repository.js / idempotencyReservation.js): once a
-- reservation for a given (tenant, organization, idempotency_key) expires,
-- that SAME idempotency_key value is legitimately reused for a brand-new,
-- unrelated email_messages row (the old row remains historical, never
-- deleted).
--
-- uq_email_messages_scope_idempotency (migration 002, already deployed and
-- frozen -- never edited after the fact) forbade this: it assumed an
-- idempotency_key value could identify at most ONE email_messages row for
-- the entire lifetime of a scope, which held before expiry-aware reuse
-- existed. Uniqueness of the CURRENT/active reservation is enforced
-- separately and unconditionally by email_idempotency_keys' own
-- UNIQUE (tenant_id, organization_id, idempotency_key) constraint; this
-- index on email_messages only needs to keep idempotency_key lookups
-- (GET /internal/emails?idempotency_key=...) fast, not unique.
DROP INDEX IF EXISTS uq_email_messages_scope_idempotency;
CREATE INDEX IF NOT EXISTS ix_email_messages_scope_idempotency
    ON email_messages (tenant_id, organization_id, idempotency_key);
