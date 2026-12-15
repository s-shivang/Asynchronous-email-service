-- 003_dlq
-- Phase 3: dead-letter storage for terminally-failed email delivery.
-- One row per FAILED_TERMINAL email, created atomically alongside the
-- email_messages status transition (same DB transaction). No admin
-- redrive/resolve API in Phase 3 -- Phase 6 owns DLQ management APIs;
-- this migration only creates the durable record.

CREATE TABLE IF NOT EXISTS email_dlq_entries (
    id                   BIGSERIAL PRIMARY KEY,
    tenant_id            BIGINT NOT NULL,
    organization_id      BIGINT NOT NULL,
    email_id             BIGINT NOT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,

    source_queue         VARCHAR(40) NOT NULL,
    terminal_reason      VARCHAR(100) NOT NULL,
    error_class          VARCHAR(16) NULL
                         CHECK (error_class IS NULL OR error_class IN ('RETRYABLE', 'PERMANENT', 'AMBIGUOUS', 'POLICY')),
    error_code           VARCHAR(64) NULL,
    error_message        TEXT NULL,
    attempt_count        INTEGER NOT NULL CHECK (attempt_count >= 1),

    status                VARCHAR(20) NOT NULL DEFAULT 'OPEN'
                          CHECK (status IN ('OPEN', 'REDRIVEN', 'RESOLVED')),
    redrive_count        INTEGER NOT NULL DEFAULT 0,
    last_redriven_at     TIMESTAMPTZ NULL,
    redriven_by_user_id  BIGINT NULL,
    resolved_at          TIMESTAMPTZ NULL,
    resolved_by_user_id  BIGINT NULL,
    resolution_note      TEXT NULL,

    actor_type           VARCHAR(20) NOT NULL DEFAULT 'SYSTEM'
                         CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),

    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_email_dlq_entries_scope_status
    ON email_dlq_entries (tenant_id, organization_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_email_dlq_entries_email
    ON email_dlq_entries (email_id);

DROP TRIGGER IF EXISTS trg_email_dlq_entries_updated_at ON email_dlq_entries;
CREATE TRIGGER trg_email_dlq_entries_updated_at
    BEFORE UPDATE ON email_dlq_entries
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();
