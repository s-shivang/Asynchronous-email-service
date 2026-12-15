# Database Schema & Migrations

PostgreSQL is the authoritative state store for emails, recipients, idempotency reservations, transactional outbox rows, delivery attempts, status transitions, templates, DLQ entries, and bulk email jobs.

## Core Tables (11 Retained Tables)

```mermaid
erDiagram
    email_templates ||--o{ email_messages : "referenced by (ON DELETE SET NULL)"
    email_templates ||--o{ email_bulk_jobs : "referenced by"
    email_messages ||--|{ email_recipients : "has"
    email_messages ||--o{ email_delivery_attempts : "records"
    email_messages ||--|{ email_status_transitions : "audits"
    email_messages ||--o{ email_outbox : "publishes via"
    email_messages ||--o{ email_dlq_entries : "fails into"
    email_messages ||--o{ email_idempotency_keys : "linked from"
    email_bulk_jobs ||--|{ email_bulk_chunks : "splits into"
    email_bulk_chunks ||--|{ email_bulk_recipients : "assigns"
    email_bulk_recipients }o--o| email_messages : "creates"
```

| Table | Responsibility |
|---|---|
| `email_templates` | Single-version templates scoped to `TENANT` (`organization_id IS NULL`) or `ORGANIZATION` (`organization_id IS NOT NULL`). Stores `subject_template`, `html_template`, `text_template`, `variable_schema`, `sample_data`. |
| `email_messages` | Authoritative email state (`QUEUED`, `PROCESSING`, `RETRY_WAIT`, `ACCEPTED`, `FAILED_TERMINAL`, `CANCELLED`, `DELIVERY_UNKNOWN`), retry counter (`attempt_count`), crash marker (`submission_started_at`), and frozen rendered snapshot (`subject`, `rendered_html`, `rendered_text`). |
| `email_recipients` | Normalized recipients (`TO`, `CC`, `BCC`) and delivery states (`PENDING`, `ACCEPTED`, `FAILED`, `CANCELLED`). |
| `email_idempotency_keys` | Enforces unique `(tenant_id, organization_id, idempotency_key)` with SHA-256 `request_hash` and `expires_at` TTL cleanup. |
| `email_outbox` | Guarantees atomic queueing (`PENDING`, `PUBLISHED`, `CANCELLED`, `PUBLISH_FAILED`) with deterministic `job_id` and stale-claim leasing (`claimed_by`, `claimed_at`). |
| `email_delivery_attempts` | Immutable attempt history (`attempt_no`, `worker_id`, `result`, `error_class`, `error_code`, `provider_message_id`). |
| `email_status_transitions` | Append-only audit trail of every email lifecycle state change. |
| `email_dlq_entries` | Terminal failure records (`OPEN`, `REDRIVEN`, `RESOLVED`, `redrive_count`) eligible for operator redrive. |
| `email_bulk_jobs` | Bulk campaign metadata and atomic aggregate counters (`total_count`, `accepted_count`, `failed_count`, `cancelled_count`). |
| `email_bulk_chunks` | Chunk partitions (`QUEUED`, `PUBLISHED`, `PROCESSING`, `COMPLETED`, `FAILED`) leased by `email-bulk-worker`. |
| `email_bulk_recipients` | Individual targets inside a bulk job referencing their generated `email_messages.id` once accepted. |

---

## Migration History & `017_simplify_portfolio_schema.sql`

- Migrations `001` through `016` remain **unmodified** so existing local databases retain an intact forward migration chain.
- Migration [017_simplify_portfolio_schema.sql](file:///c:/Users/ptssh/Desktop/Email-delivery-system/src/db/migrations/017_simplify_portfolio_schema.sql) converts the enterprise schema into the simplified schema:
  1. Drops `email_attachments`, `email_webhook_events`, `email_suppressions`, `email_layouts`, `email_template_versions`, `email_sender_identities`, `email_provider_configs`, and `email_provider_catalog`.
  2. Migrates published/draft template content (`subject_template`, `compiled_html`, `compiled_text`, `variable_schema`, `sample_data`) onto `email_templates` **before** dropping `email_template_versions`.
  3. Deletes any `PLATFORM`-scoped rows (`tenant_id IS NULL` or `organization_id IS NULL`) and restores `NOT NULL` constraints on `tenant_id` and `organization_id`.
  4. Normalizes historical webhook/bounce statuses honestly without converting failures into successes:
     - `DELIVERED` / `PARTIALLY_DELIVERED` -> `ACCEPTED`
     - `BOUNCED` / `COMPLAINED` / `SUPPRESSED` -> `FAILED_TERMINAL` (`email_messages`) / `FAILED` (`email_recipients`)
     - Recipient `UNKNOWN` -> `FAILED`

### Irreversible Data Loss Warning

> [!WARNING]
> Only apply migration `017_simplify_portfolio_schema.sql` against a **fresh or disposable local development database**. Running `017` permanently deletes `PLATFORM`-scoped rows, non-active historical template versions, layout records, provider configs, sender identities, webhook events, suppressions, and attachment metadata. Although [017_simplify_portfolio_schema.down.sql](file:///c:/Users/ptssh/Desktop/Email-delivery-system/src/db/migrations/017_simplify_portfolio_schema.down.sql) restores the empty tables and columns for migration tooling tests, **a down migration cannot recover deleted data**.

---

## Fresh Installations Baseline Schema

For fresh portfolio setups that prefer inspecting or bootstrapping the simplified schema directly without running migrations `001`–`017`, use:
- [docs/schema-baseline.sql](file:///c:/Users/ptssh/Desktop/Email-delivery-system/docs/schema-baseline.sql)

For normal local development with `npm run migrate`, run:

```bash
npm run migrate:status
npm run migrate
```
