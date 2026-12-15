-- Workstream 5: dedicated bulk-email domain. Bulk is NEVER accepted through
-- POST /internal/emails (that API's SINGLE_SEND_PRIORITIES explicitly
-- excludes "bulk" -- see validators/emailRequest.js) -- a bulk send gets its
-- own first-class lifecycle:
--
--   email_bulk_jobs         one row per campaign/bulk send, with the
--                           template/sender/provider locked at creation and
--                           running total/queued/accepted/suppressed/failed/
--                           cancelled counters (spec: truthful counts, never
--                           a single flattened "cancelled" outcome).
--   email_bulk_recipients   the durable audience SNAPSHOT -- resolved once,
--                           at upload time, never re-resolved against a live
--                           audience later (the same "snapshot, don't
--                           re-resolve" discipline templates/attachments
--                           already use elsewhere in this service).
--   email_bulk_chunks       bounded slices of the snapshot (EMAIL_BULK_CHUNK_SIZE
--                           recipients each), the unit the outbox-style
--                           dispatcher (bulkChunkDispatcher.service.js)
--                           claims and publishes onto the ALREADY-SCAFFOLDED
--                           "email-bulk" BullMQ queue (config/queues.js).
--
-- Each bulk_recipient becomes an ORDINARY email_messages row via the
-- existing emailAcceptance.service.js#accept() (classification 'BULK',
-- priority 'bulk', already-valid enum values in migration 002) -- so
-- suppression, idempotency, provider selection, retry, and DLQ are all the
-- SAME code path bulk and single-send both go through, never a bulk-only
-- shortcut around any of them.

CREATE TABLE IF NOT EXISTS email_bulk_jobs (
    id                    BIGSERIAL PRIMARY KEY,
    tenant_id             BIGINT NOT NULL CHECK (tenant_id > 0),
    organization_id       BIGINT NOT NULL CHECK (organization_id > 0),
    user_id               BIGINT NULL,
    actor_type            VARCHAR(20) NOT NULL DEFAULT 'USER'
                          CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),
    caller                VARCHAR(40) NOT NULL,

    display_name          VARCHAR(200) NOT NULL,
    -- Locked at creation, exactly like email_messages.template_id/
    -- template_version_id -- a campaign that runs for hours/days must never
    -- have its rendered content silently change mid-flight because someone
    -- published a new template version.
    template_code         VARCHAR(100) NOT NULL,
    template_id           BIGINT NULL,
    template_version_id   BIGINT NULL,
    sender_identity_id    BIGINT NULL,
    provider_config_id    BIGINT NULL,

    status                VARCHAR(20) NOT NULL DEFAULT 'DRAFT'
                          CHECK (status IN ('DRAFT', 'QUEUED', 'PROCESSING', 'PAUSED', 'COMPLETED', 'CANCELLED', 'FAILED')),
    chunk_size            INTEGER NOT NULL CHECK (chunk_size > 0),

    -- Running counters, updated transactionally alongside each recipient's
    -- own status transition (never a live aggregate COUNT(*) scan over
    -- potentially hundreds of thousands of email_bulk_recipients rows on
    -- every status poll).
    total_count           INTEGER NOT NULL DEFAULT 0 CHECK (total_count >= 0),
    queued_count          INTEGER NOT NULL DEFAULT 0 CHECK (queued_count >= 0),
    accepted_count        INTEGER NOT NULL DEFAULT 0 CHECK (accepted_count >= 0),
    suppressed_count      INTEGER NOT NULL DEFAULT 0 CHECK (suppressed_count >= 0),
    failed_count          INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
    cancelled_count       INTEGER NOT NULL DEFAULT 0 CHECK (cancelled_count >= 0),

    error_message         TEXT NULL,
    finalized_at          TIMESTAMPTZ NULL,
    started_at            TIMESTAMPTZ NULL,
    completed_at          TIMESTAMPTZ NULL,
    cancelled_at          TIMESTAMPTZ NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_email_bulk_jobs_scope_status ON email_bulk_jobs (tenant_id, organization_id, status, created_at DESC);

DROP TRIGGER IF EXISTS trg_email_bulk_jobs_updated_at ON email_bulk_jobs;
CREATE TRIGGER trg_email_bulk_jobs_updated_at
    BEFORE UPDATE ON email_bulk_jobs
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_bulk_recipients (
    id                    BIGSERIAL PRIMARY KEY,
    bulk_job_id           BIGINT NOT NULL REFERENCES email_bulk_jobs (id) ON DELETE RESTRICT,
    tenant_id             BIGINT NOT NULL CHECK (tenant_id > 0),
    organization_id       BIGINT NOT NULL CHECK (organization_id > 0),
    -- Stable per-job ordering, assigned at upload time -- what chunk
    -- assignment at finalize time slices by (never the mutable id sequence
    -- alone, which upload batching could otherwise interleave oddly).
    seq                   BIGINT NOT NULL,

    email_address         VARCHAR(320) NOT NULL,
    normalized_email      VARCHAR(320) NOT NULL,
    recipient_name        VARCHAR(200) NULL,
    template_data         JSONB NULL,

    chunk_id              BIGINT NULL,
    status                VARCHAR(20) NOT NULL DEFAULT 'PENDING'
                          CHECK (status IN ('PENDING', 'ACCEPTED', 'SUPPRESSED', 'FAILED', 'CANCELLED')),
    email_id              BIGINT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    error_code            VARCHAR(64) NULL,
    error_message         TEXT NULL,
    processed_at          TIMESTAMPTZ NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),

    UNIQUE (bulk_job_id, seq)
);

-- The chunk worker's own claim: "give me this chunk's still-PENDING
-- recipients" -- the index a resumed/retried chunk job actually needs.
CREATE INDEX IF NOT EXISTS ix_email_bulk_recipients_chunk_status ON email_bulk_recipients (chunk_id, status) WHERE chunk_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_email_bulk_recipients_job_status ON email_bulk_recipients (bulk_job_id, status);

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_bulk_chunks (
    id                    BIGSERIAL PRIMARY KEY,
    bulk_job_id           BIGINT NOT NULL REFERENCES email_bulk_jobs (id) ON DELETE RESTRICT,
    chunk_index           INTEGER NOT NULL,
    recipient_count       INTEGER NOT NULL CHECK (recipient_count > 0),

    -- Mirrors email_outbox's PENDING/PUBLISHED split (see
    -- outbox.repository.js's own doc comment): QUEUED rows are durable and
    -- claimed by bulkChunkDispatcher.service.js; PUBLISHED means a BullMQ
    -- job now exists (job-level `attempts` makes the CONSUMER side of a
    -- crash resumable -- see migration comment at the top of this file).
    status                VARCHAR(20) NOT NULL DEFAULT 'QUEUED'
                          CHECK (status IN ('QUEUED', 'PUBLISHED', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED')),
    claimed_by            VARCHAR(200) NULL,
    claimed_at            TIMESTAMPTZ NULL,
    published_at          TIMESTAMPTZ NULL,
    started_at            TIMESTAMPTZ NULL,
    completed_at          TIMESTAMPTZ NULL,
    last_error            TEXT NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),

    UNIQUE (bulk_job_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS ix_email_bulk_chunks_dispatch ON email_bulk_chunks (status, id) WHERE status = 'QUEUED';

DROP TRIGGER IF EXISTS trg_email_bulk_chunks_updated_at ON email_bulk_chunks;
CREATE TRIGGER trg_email_bulk_chunks_updated_at
    BEFORE UPDATE ON email_bulk_chunks
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

ALTER TABLE email_bulk_recipients
    ADD CONSTRAINT fk_email_bulk_recipients_chunk FOREIGN KEY (chunk_id) REFERENCES email_bulk_chunks (id) ON DELETE RESTRICT;
