-- Revert 002_core_messages (dependency-safe order: children first).
-- Leaves 001_service_foundation (email_set_updated_at) in place.
DROP TABLE IF EXISTS email_status_transitions;
DROP TABLE IF EXISTS email_idempotency_keys;
DROP TABLE IF EXISTS email_outbox;
DROP TABLE IF EXISTS email_delivery_attempts;
DROP TABLE IF EXISTS email_recipients;
DROP TABLE IF EXISTS email_messages;
