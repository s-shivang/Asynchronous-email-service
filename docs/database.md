# Database Plan — `triostack_email` (PostgreSQL 16)

Conventions (from `WhatsApp-Bulk-Messaging-Service` and `tenant-organization-service`): `snake_case`, `BIGSERIAL` ids,
`tenant_id BIGINT NOT NULL`, `organization_id BIGINT NOT NULL`, `user_id BIGINT NULL`, `actor_type VARCHAR(20) NOT NULL`,
`created_at/updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`, statuses as `VARCHAR(32)` + `CHECK`, index names
`ix_<table>_<cols>`, unique `uq_<table>_<cols>`, migrations `src/db/migrations/NNN_name.sql` (+ `.down.sql`), tracked in
`schema_migrations`. Every tenant-owned table carries both scope columns even when reachable through a parent, so no
query ever needs a join to enforce scope.

## Migration 002 — core messages (Phase 2) — IMPLEMENTED in `002_core_messages.sql`

Implemented deviations from the draft below: `idempotency_key` is NOT NULL (header is mandatory); `email_status_transitions` and `email_idempotency_keys` live in 002 (not a separate migration); `email_outbox.status` also allows `CANCELLED`; `email_recipients` has `UNIQUE (email_id, normalized_email)`; `email_messages` adds `content_mode`, `template_code`, `PARTIALLY_DELIVERED`; all FKs are `ON DELETE RESTRICT`.

### email_messages
| column | type | notes |
|---|---|---|
| id | BIGSERIAL PK | |
| tenant_id / organization_id | BIGINT NOT NULL | |
| user_id | BIGINT NULL | |
| actor_type | VARCHAR(20) NOT NULL | |
| software_id | BIGINT NULL | audit only |
| caller | VARCHAR(40) NOT NULL | `bff`, `notification-service` |
| event_code | VARCHAR(100) NULL | e.g. `payment.received` |
| classification | VARCHAR(16) NOT NULL DEFAULT 'STANDARD' | STANDARD / TEST / BULK |
| priority | VARCHAR(16) NOT NULL | critical / transactional / bulk |
| queue_name | VARCHAR(40) NOT NULL | |
| template_id / template_version_id | BIGINT NULL | FK (nullable, added in 004) |
| provider_config_id / sender_identity_id | BIGINT NULL | FK (added in 003) |
| bulk_job_id / bulk_chunk_id | BIGINT NULL | (added in 006) |
| from_email / from_name | VARCHAR(320) / VARCHAR(200) | resolved sender snapshot |
| reply_to | VARCHAR(320) NULL | |
| subject | TEXT NOT NULL | rendered |
| rendered_html / rendered_text | TEXT NULL | capped by `EMAIL_RENDER_MAX_HTML_BYTES` |
| template_data | JSONB NULL | input variables (redacted keys allowed) |
| status | VARCHAR(32) NOT NULL DEFAULT 'QUEUED' | CHECK list per architecture §5 |
| attempt_count | INTEGER NOT NULL DEFAULT 0 | |
| next_retry_at | TIMESTAMPTZ NULL | |
| idempotency_key | VARCHAR(200) NOT NULL | header is mandatory |
| provider | VARCHAR(20) NULL | |
| provider_message_id | VARCHAR(255) NULL | |
| submitted_at / accepted_at / delivered_at / failed_at / cancelled_at | TIMESTAMPTZ NULL | |
| last_error_code / last_error_message | VARCHAR(64) / TEXT | |
| archived_at / deleted_at | TIMESTAMPTZ NULL | soft markers |
| metadata | JSONB NOT NULL DEFAULT '{}' | request id, auth type, etc. |
| created_at / updated_at | TIMESTAMPTZ | |

Indexes: `(tenant_id, organization_id, status)`, `(tenant_id, organization_id, created_at DESC)`,
`(tenant_id, organization_id, classification)`, `provider_message_id` (partial, NOT NULL),
`uq (tenant_id, organization_id, idempotency_key)`, `(status, next_retry_at)`.

### email_recipients
id, email_id FK, tenant_id, organization_id, type `TO|CC|BCC`, original_email, normalized_email (lower/trim), display_name,
status, provider_recipient_id, accepted_at, delivered_at, bounced_at, failed_at, suppressed_reason, error_code,
error_message, metadata JSONB, timestamps. Indexes: `(email_id)`, `(tenant_id, organization_id, normalized_email)`,
`(tenant_id, organization_id, status)`.

### email_delivery_attempts
id, email_id, recipient_id NULL, tenant_id, organization_id, attempt_no, provider, provider_config_id NULL, result,
error_class, error_code, error_message (redacted), retryable BOOLEAN, started_at, completed_at, next_retry_at,
provider_response_reference TEXT (never full SMTP transcript with secrets), worker_id, timestamps.
Indexes: `(email_id, attempt_no)` unique, `(tenant_id, organization_id, started_at DESC)`.

### email_outbox
id, email_id NULL, bulk_chunk_id NULL (006), tenant_id, organization_id, queue_name, job_name, job_id VARCHAR(120) UNIQUE,
payload JSONB (ids only, never content), status `PENDING|PUBLISHED|PUBLISH_FAILED`, available_at, published_at,
attempt_count, last_error, claimed_by, claimed_at, timestamps.
Indexes: `(status, available_at) WHERE status = 'PENDING'`, `(email_id)`.

### email_idempotency_keys
tenant_id, organization_id, operation VARCHAR(40), idempotency_key VARCHAR(200), fingerprint CHAR(64),
resource_type, resource_id BIGINT, response_snapshot JSONB, created_at, expires_at.
PK `(tenant_id, organization_id, operation, idempotency_key)`.

### email_status_transitions
id, email_id, tenant_id, organization_id, from_status, to_status, reason VARCHAR(100), actor_type, user_id NULL,
attempt_no NULL, created_at. Index `(email_id, created_at)`.

## Migration 003 — DLQ (Phase 3) — IMPLEMENTED in `003_dlq.sql`

Implemented deviation from the draft below: `email_id` is `BIGINT NOT NULL` (not nullable) with `ON DELETE RESTRICT`
to `email_messages` — a DLQ entry always belongs to exactly one message; `bulk_chunk_id` is deferred to the bulk
phase's own migration rather than added here unused. `actor_type` defaults `'SYSTEM'` (worker-created, not caller-attributed).

### email_dlq_entries
id, tenant_id, organization_id, email_id (FK, RESTRICT), source_queue, terminal_reason VARCHAR(100),
error_class, error_code, error_message, attempt_count, status `OPEN|REDRIVEN|RESOLVED`, redrive_count, last_redriven_at,
redriven_by_user_id NULL, resolved_at, resolved_by_user_id NULL, resolution_note, actor_type DEFAULT 'SYSTEM', timestamps.
Indexes: `(tenant_id, organization_id, status, created_at DESC)`, `(email_id)`.
Created only by `deliveryAttempt.service.js`'s terminal-failure path, in the same transaction as the `FAILED_TERMINAL`
transition (docs/phase-3-queue-reliability.md §11) — never independently.

## Migration 004 — providers & senders (Phase 4) — IMPLEMENTED in `004_provider_configs.sql`

Implemented deviations from the original draft below: the catalog is keyed by `provider_code` (a short slug, e.g.
`"smtp"`) rather than `provider_type` directly, so multiple catalog entries could one day share a `provider_type`;
the entire SMTP config (host/port/secure/timeouts/username/password) is encrypted as one JSON envelope
(`encrypted_config`) rather than splitting secret vs. non-secret fields into `config` + `credentials_encrypted` —
simpler, and nothing non-secret in the SMTP config model needed to be queried unencrypted; `secret_fingerprint` is a
full SHA-256 hex digest of the password alone (`src/providers/smtp/smtp.config.js#fingerprintSecret`), not a
16-char credential fingerprint; sender identities store `normalized_email`/`domain` (matching Phase 2's recipient
normalization convention) instead of a bare `sender_email`, and verification is administrative-only in Phase 4 (no
`verification_method` column — see `docs/phase-4-smtp-provider.md` "Sender verification honesty"). This migration
also adds `email_messages.submission_started_at` (the durable "provider invocation marker" reconciliation depends
on) and the FKs from `email_messages.provider_config_id`/`sender_identity_id` and
`email_delivery_attempts.provider_config_id` that Phase 2/3 left unvalidated.

### email_provider_catalog (global, not tenant-owned; seeded with one `smtp` row)
id, provider_code VARCHAR(20) UNIQUE, display_name, provider_type (`SMTP|SES|RESEND|SENDGRID`), capabilities JSONB
(`supportsWebhook`/`supportsRecipientStatus`/`supportsReconciliation`/`supportsCustomMessageId`/`supportsBulk`,
all `false` for the Phase 4 SMTP row), active, timestamps.

### email_provider_configs
id, tenant_id, organization_id, user_id NULL, actor_type DEFAULT 'SYSTEM', provider_catalog_id (FK, RESTRICT),
provider_code, display_name, encrypted_config TEXT (AES-256-GCM envelope, `src/security/credentialEncryption.js`),
encryption_version INTEGER, secret_fingerprint CHAR(64), priority INTEGER, active, is_default, last_tested_at,
last_test_status (`CONNECTED|FAILED` NULL), last_test_error_code NULL, archived_at, timestamps.
Indexes: `(tenant_id, organization_id) WHERE archived_at IS NULL`, partial `(tenant_id, organization_id) WHERE
is_default AND archived_at IS NULL`, `(tenant_id, organization_id, priority) WHERE active AND archived_at IS NULL`.

### email_sender_identities
id, tenant_id, organization_id, user_id NULL, actor_type DEFAULT 'SYSTEM', provider_config_id (FK, RESTRICT),
display_name, email_address, normalized_email, domain, verification_status (`UNVERIFIED|PENDING|VERIFIED|FAILED`),
active, is_default, verified_at NULL, archived_at, timestamps.
Indexes: `uq (tenant_id, organization_id, provider_config_id, normalized_email) WHERE archived_at IS NULL`,
`(tenant_id, organization_id) WHERE archived_at IS NULL`, partial `(tenant_id, organization_id,
provider_config_id) WHERE is_default AND archived_at IS NULL`.

## Migration 006 — templates & layouts (Phase 7) — IMPLEMENTED in `006_templates.sql`

Implemented deviations from the original draft below (kept for history; see
`docs/phase-7-template-backend.md` for the full rationale): the migration number is `006` (`005` was already taken
by Phase 6's `005_delivery_admin.sql` index-only migration); `email_layouts` has **no separate versions table** --
a single row per layout with `designer_schema` directly (spec §27's simpler model, no draft/publish lifecycle for
layouts); the immutable-content column on template versions is `version_status` (not `state`), with a fourth value
`SUPERSEDED` (the previous `PUBLISHED` row when a newer one is published) in addition to `DRAFT`/`PUBLISHED`/
`ARCHIVED`; there is no `is_system`/`is_locked`/`allow_override`/`active_version_id` on `email_templates` -- those
fields were never required by the Phase 7 spec's own field list and were dropped to avoid speculative schema;
`email_template_versions.body_definition` is named `designer_schema` (matching `email_layouts.designer_schema` and
the shared `src/templates/designerSchema.js` validator); `layout_version_id` is `layout_id` (no layout versioning);
`source_version_id` was added (not in the original draft) to record rollback/duplication provenance (spec §36/§58).
The ownership/scope-match predicate used by every read AND write is `(tenant_id = caller.tenantId AND
(organization_id IS NULL OR organization_id = caller.organizationId)) OR scope_type = 'PLATFORM'` -- see
`docs/phase-7-template-backend.md` §1 for why a naive `tenant_id = $x AND organization_id = $y` is wrong for a
`TENANT`-scoped row (whose `organization_id` is `NULL`).

### email_layouts
id, scope_type `PLATFORM|TENANT|ORGANIZATION`, tenant_id NULL, organization_id NULL, user_id NULL, actor_type,
layout_code VARCHAR(100), name, designer_schema JSONB (`{version, styles, header: Block[], footer: Block[]}`),
active, archived_at, timestamps. CHECK: scope columns consistent with scope_type (`ck_email_layouts_scope`).
Indexes: `uq (scope_type, coalesce(tenant_id,0), coalesce(organization_id,0), layout_code) WHERE archived_at IS NULL`,
`(tenant_id, organization_id) WHERE archived_at IS NULL`.

### email_templates
id, scope_type (`PLATFORM|TENANT|ORGANIZATION`, explicit — never a fake tenant), tenant_id NULL, organization_id NULL,
template_code VARCHAR(100), name, category VARCHAR(50), description, event_code, status `DRAFT|PUBLISHED|ARCHIVED`,
active, current_draft_version_id NULL, published_version_id NULL (both FK to `email_template_versions`, added via
`ALTER TABLE` after that table exists), created_by_user_id NULL, updated_by_user_id NULL, actor_type, archived_at,
timestamps. CHECK: scope columns consistent with scope_type (`ck_email_templates_scope`).
Indexes: `uq (scope_type, coalesce(tenant_id,0), coalesce(organization_id,0), template_code) WHERE archived_at IS NULL`,
`(tenant_id, organization_id, category)`, `(tenant_id, organization_id, updated_at DESC)`, `(event_code) WHERE event_code IS NOT NULL`.

### email_template_versions
id, template_id (FK, RESTRICT), version_no, version_status `DRAFT|PUBLISHED|SUPERSEDED|ARCHIVED`, subject_template TEXT,
preheader TEXT, designer_schema JSONB (block tree with stable block ids), compiled_html TEXT, compiled_text TEXT
(produced at publish only), variable_schema JSONB, sample_data JSONB, layout_id NULL (FK to `email_layouts`,
RESTRICT), checksum CHAR(64), source_version_id NULL (FK to self, RESTRICT -- rollback/duplication provenance),
created_by_user_id NULL, actor_type, published_at, published_by_user_id NULL, archived_at, timestamps.
`uq (template_id, version_no)`, index `(template_id, version_status)`.
A DB trigger (`trg_template_version_immutable` / `email_template_version_immutable()`) rejects UPDATE of any content
column (subject/preheader/designer_schema/compiled_html/compiled_text/variable_schema/sample_data/layout_id/
checksum/published_at/published_by_user_id) when `OLD.version_status = 'PUBLISHED'`.

### email_messages (extended by 006)
`template_id BIGINT NULL` was added (FK to `email_templates`, RESTRICT); the existing `template_version_id` column
(migration 002, previously FK-less) got its FK to `email_template_versions` (RESTRICT) for the first time. Both are
resolved and locked at ACCEPTANCE time (never re-resolved at worker/execution time) -- see
`docs/phase-7-template-backend.md` §7 "Template resolution & exact-version freezing".

## Migration 007 — webhooks & suppressions (Phase 10)

This replaces an earlier Phase 0 draft of this section (originally numbered "Migration 006"), which sketched a
different, simpler shape (`processed BOOLEAN` instead of a processing-status state machine, no fingerprint-based
idempotency, no bounce classification, no dedicated timestamp columns on `email_recipients`). The shipped migration is
`007_webhooks_suppressions.sql` (006 was already taken by the template backend, see above); this section documents
what actually shipped, not the original sketch.

### email_provider_configs (altered)
Two columns added: `webhook_secret_encrypted TEXT NULL` (same AES-256-GCM envelope as `encrypted_config`, issued via
`POST /internal/providers/:id/webhook-secret` and shown to the caller exactly once), `webhook_secret_fingerprint
VARCHAR(64) NULL` (sha256 of the plaintext, support/audit comparison only — never reversible).

### email_provider_catalog (altered)
The `provider_type` CHECK constraint gained a `'TEST'` member, and one inert catalog row (`provider_code = 'test'`) was
seeded — the dev/test-only webhook fixture (`src/webhooks/providers/test.webhookAdapter.js`). Seeding the row does not
by itself expose anything: `providerWebhook.registry.js` refuses to resolve this adapter at all when
`NODE_ENV === "production"`, regardless of what any config row says.

### email_recipients (altered)
Two columns added: `complained_at TIMESTAMPTZ NULL` (the frozen status enum already had `COMPLAINED`, but no
timestamp column for it) and `last_webhook_event_at TIMESTAMPTZ NULL` (the out-of-order-event reference the state
machine compares a new event's `occurred_at` against — see `webhooks/deliveryStateMachine.js`).

### email_webhook_events
id, provider_code, provider_config_id (FK, RESTRICT), tenant_id, organization_id (both derived from
`provider_config_id` at insert time, never from the request), external_event_id NULL, fingerprint CHAR(64) NOT NULL
(sha256 — provider's own event id when present, else a deterministic fallback over
provider_code+event_type+message_id+recipient+occurred_at, see `webhooks/webhookIdempotency.js`),
external_message_id NULL, event_type VARCHAR(100) (the provider's own raw string), normalized_type
(`DELIVERED|BOUNCED|COMPLAINED|DEFERRED|REJECTED|DROPPED|UNKNOWN`), bounce_classification NULL
(`HARD_BOUNCE|SOFT_BOUNCE`), recipient_email NULL, email_id NULL, recipient_id NULL (both populated once matched, never
before), occurred_at NULL (provider-reported), received_at (server time), verified BOOLEAN NOT NULL, processing_status
(`RECEIVED|PROCESSING|PROCESSED|FAILED|UNMATCHED`), processed_at NULL, processing_attempts INT NOT NULL DEFAULT 0,
next_attempt_at NULL, failure_reason NULL, payload JSONB (redacted at ingestion — the adapter's own `safePayload`,
never the raw provider body), headers_safe JSONB (an allowlisted header subset only), actor_type, timestamps.
`UNIQUE (provider_config_id, fingerprint)` is the actual idempotency enforcement (`ON CONFLICT DO NOTHING` at insert)
— everything else in the pipeline is built on top of that one guarantee. Indexes: `(tenant_id, organization_id,
processing_status)` (claim-batch scan), `(tenant_id, organization_id, received_at DESC)` (admin list), `(email_id)`,
`(recipient_email)`.

### email_suppressions
id, tenant_id, organization_id, normalized_email, email_hash CHAR(64) (sha256, non-reversible, support/audit
comparison), reason (`BOUNCE|COMPLAINT|MANUAL|BLOCKED|UNSUBSCRIBED|POLICY` — Phase 10 only ever writes the first
three), source VARCHAR(100) (`webhook:<provider_code>` or `manual`), note NULL, active BOOLEAN NOT NULL DEFAULT true,
email_id NULL, recipient_id NULL, webhook_event_id NULL, provider_config_id NULL (all four are evidence links, NULL
for a manual suppression), expires_at NULL (reserved, unused in Phase 10), created_by_user_id NULL, actor_type,
released_at NULL, released_by_user_id NULL, release_reason NULL, timestamps. A release (`POST
/internal/suppressions/:id/release`) sets `active = false` plus the three `released_*` columns — it is never a
DELETE, and a later re-suppression is always a brand-new row, not a reactivation of the old one. Partial unique index
`(tenant_id, organization_id, normalized_email) WHERE active` is what makes "at most one active suppression per
address" a database guarantee, not just an application check — `suppression.service.js#suppressIfNotActive` catches
the resulting unique-violation as an expected concurrent-duplicate outcome, not an error. Indexes: `(tenant_id,
organization_id, active)`, `(tenant_id, organization_id, reason)`.

## Migration 008 (draft, not yet built) — bulk (Bulk phase)

Renumbered from this section's original "Migration 007" placeholder now that 007 is taken by the real Phase 10
webhooks/suppressions migration above. Still a forward-looking sketch, not yet implemented — the exact number when
this phase actually ships depends on what else lands first.

### email_bulk_jobs
id, tenant_id, organization_id, user_id NULL, actor_type, software_id NULL, caller, name, event_code, template_id,
template_version_id, provider_config_id NULL, sender_identity_id NULL, priority (`bulk`), idempotency_key, status,
chunk_size, total_count, pending_count, queued_count, accepted_count, delivered_count, failed_count, suppressed_count,
cancelled_count, duplicate_count, global_data JSONB, last_error, created_at, started_at, completed_at, cancelled_at,
cancel_requested_at, updated_at.
Indexes: `(tenant_id, organization_id, status)`, `(tenant_id, organization_id, created_at DESC)`,
`uq (tenant_id, organization_id, idempotency_key)`.

### email_bulk_chunks
id, bulk_job_id, tenant_id, organization_id, chunk_no, status, recipient_count, processed_count, accepted_count,
failed_count, cancelled_count, attempt_count, last_error, created_at, started_at, completed_at, updated_at.
`uq (bulk_job_id, chunk_no)`, `(bulk_job_id, status)`.

### email_bulk_recipients
id, bulk_job_id, chunk_id, tenant_id, organization_id, normalized_email, original_email, display_name, data JSONB,
status (`PENDING|QUEUED|ACCEPTED|DELIVERED|FAILED|SUPPRESSED|CANCELLED|DUPLICATE`), email_id NULL (the
`email_messages` row once created), error_code, error_message, timestamps.
`uq (bulk_job_id, normalized_email)`, `(chunk_id, status)`, `(tenant_id, organization_id, normalized_email)`.

Aggregate counts on `email_bulk_jobs` are recomputed from `email_bulk_recipients` by the worker after each chunk, inside
one UPDATE, so they always reconcile.

## Migration 008 — audit (Phase 6)

### email_audit_events
id, tenant_id, organization_id, user_id NULL, actor_type, caller, action VARCHAR(80), entity_type, entity_id BIGINT,
request_id, description, metadata JSONB, created_at. Index `(tenant_id, organization_id, created_at DESC)`.
(Mirrors the platform audit-log-service payload so the BFF can also forward a summary via `sendAuditLog`.)

## Retention & safety (Phase 13)
- `rendered_html/rendered_text` nulled after `EMAIL_RENDERED_CONTENT_RETENTION_DAYS` (default 90) for non-TEST mail; attempts and transitions are never purged by the ordinary job.
- Bulk delete = `deleted_at` on `email_messages` only; FKs from attempts/webhooks/transitions are `ON DELETE RESTRICT` so a hard delete is impossible without the privileged purge procedure.
