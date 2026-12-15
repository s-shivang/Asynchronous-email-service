-- 005_delivery_admin
-- Phase 6: delivery administration (message list/detail, attempt/transition
-- history, DLQ list/detail/redrive). No new tables -- migrations 002/003
-- already carry every column Phase 6 needs (including the DLQ audit fields
-- redrive requires: redrive_count, last_redriven_at, redriven_by_user_id,
-- resolved_at, resolved_by_user_id, resolution_note). This migration adds
-- exactly ONE new index; every other index spec §14 suggested already
-- exists from an earlier migration (see docs/phase-6-delivery-admin.md
-- "Indexes" for the full audit of what already covered each pattern).
--
-- email_messages already has:
--   ix_email_messages_scope_created  (tenant_id, organization_id, created_at DESC)
--   ix_email_messages_scope_status   (tenant_id, organization_id, status)
-- Neither serves "filter by status AND sort by created_at DESC" (Phase 6's
-- most common admin query shape, e.g. ?status=FAILED_TERMINAL) as well as a
-- single composite index carrying both -- the existing status index has no
-- sort key, so a status-filtered page still needs a full sort step.
CREATE INDEX IF NOT EXISTS ix_email_messages_scope_status_created
    ON email_messages (tenant_id, organization_id, status, created_at DESC);
