DROP INDEX IF EXISTS ix_email_messages_scope_idempotency;
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_messages_scope_idempotency
    ON email_messages (tenant_id, organization_id, idempotency_key);
