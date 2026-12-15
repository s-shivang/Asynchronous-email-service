-- 001_service_foundation
-- Phase 1: service foundation only. No business tables (email_messages,
-- email_recipients, email_outbox, ... arrive in Phase 2+ migrations).
--
-- Provides the shared trigger function every tenant-owned table will attach
-- to its updated_at column, so later migrations stay declarative.

CREATE OR REPLACE FUNCTION email_set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION email_set_updated_at() IS
    'asynchronous-email-service: BEFORE UPDATE trigger body that refreshes updated_at';
