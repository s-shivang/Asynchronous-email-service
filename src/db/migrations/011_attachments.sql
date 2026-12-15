-- Phase 14 (attachments, Workstream 1): an immutable REFERENCE/snapshot of
-- an attachment resolved from the trusted internal document/storage
-- contract at acceptance time (spec 1.1/1.2) -- binaries are never stored
-- in PostgreSQL. Every column below is captured ONCE, at acceptance time,
-- from the storage service's own answer (never from client-supplied
-- filename/MIME/size), so a later change to the underlying object can never
-- retroactively alter what this email is understood to have sent.
--
-- ON DELETE RESTRICT (same convention as email_recipients/email_outbox/
-- email_delivery_attempts): an email_messages row can never be deleted out
-- from under its attachment references.
CREATE TABLE IF NOT EXISTS email_attachments (
    id                BIGSERIAL PRIMARY KEY,
    email_id          BIGINT NOT NULL REFERENCES email_messages (id) ON DELETE RESTRICT,
    tenant_id         BIGINT NOT NULL,
    organization_id   BIGINT NOT NULL,

    storage_provider  VARCHAR(40) NOT NULL,
    storage_object_id VARCHAR(200) NOT NULL,
    storage_key       VARCHAR(500) NULL,

    original_filename VARCHAR(255) NOT NULL,
    content_type      VARCHAR(200) NOT NULL,
    size_bytes        BIGINT NOT NULL CHECK (size_bytes >= 0),
    checksum_sha256   CHAR(64) NULL,

    disposition       VARCHAR(20) NOT NULL DEFAULT 'ATTACHMENT' CHECK (disposition IN ('ATTACHMENT', 'INLINE')),
    content_id        VARCHAR(200) NULL,

    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_email_attachments_email
    ON email_attachments (email_id, tenant_id, organization_id);

-- Retention-awareness lookups (spec 1.4: "make attachment deletion/storage
-- retention aware of outstanding emails") -- the document/storage service
-- queries this BEFORE deleting an object to check whether any email still
-- references it and, if so, whether that email has reached a terminal state.
CREATE INDEX IF NOT EXISTS ix_email_attachments_storage_object
    ON email_attachments (storage_provider, storage_object_id);
