# API Endpoint Reference

Base URL (local): `http://127.0.0.1:9120`

All `/internal/*` endpoints require valid BFF authentication (`Authorization: Bearer <INTERNAL_SERVICE_TOKEN>`) and scope headers:
- `X-Tenant-Id: <positive integer>`
- `X-Organization-Id: <positive integer>`
- Optional: `X-User-Id`, `X-Actor-Type`, `X-Software-Id`, `X-Request-Id`

---

## Health & Diagnostics

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/health` | Public | Liveness check (`{ status: "healthy", service, role, timestamp }`) |
| `GET` | `/ready` | Public | Readiness check (`database`, `redis`, `queues`, `migrations`) |
| `GET` | `/internal/context` | BFF (non-prod only) | Echoes parsed `req.internalContext` for local verification |

---

## Email Acceptance & Queries (`/internal/emails`)

| Method | Path | Headers | Description |
|---|---|---|---|
| `POST` | `/internal/emails` | `Idempotency-Key` | Accept RAW or TEMPLATE email into PostgreSQL transactional outbox (`202 QUEUED`, or `200` + `Idempotent-Replay: true`) |
| `GET` | `/internal/emails` | Scoped | Paginated email list (`status`, `priority`, `event_code`, `recipient`, `created_from`, `created_to`, `page`, `limit`) |
| `GET` | `/internal/emails/:id` | Scoped | Full email detail including recipients, delivery attempts, status transitions, outbox & DLQ info |
| `GET` | `/internal/emails/:id/attempts` | Scoped | Delivery attempts ordered by `attempt_no` |
| `GET` | `/internal/emails/:id/transitions` | Scoped | Immutable status transition history |
| `POST` | `/internal/emails/:id/cancel` | Scoped | Cancel email if `QUEUED` or `RETRY_WAIT` (`409` otherwise) |
| `GET` | `/internal/email-delivery/summary` | Scoped | Scoped status counts (`queued`, `processing`, `retry_wait`, `accepted`, `failed_terminal`, `cancelled`, `delivery_unknown`, `open_dlq`) |

### Example: Send Template Email (`POST /internal/emails`)

```json
{
  "event_code": "order.confirmed",
  "template_code": "order_confirmation",
  "recipients": [
    { "type": "to", "email": "alice@example.com", "name": "Alice" }
  ],
  "data": {
    "customerName": "Alice",
    "orderId": "ORD-9042"
  },
  "priority": "transactional"
}
```

Response (`202 Accepted`):

```json
{
  "success": true,
  "data": {
    "email_id": "42",
    "status": "QUEUED",
    "replayed": false
  }
}
```

---

## Dead Letter Queue & Outbox Admin

| Method | Path | Description |
|---|---|---|
| `GET` | `/internal/dlq` | Paginated DLQ entries (`status`, `error_class`, `error_code`, `source_queue`, `created_from`, `created_to`) |
| `GET` | `/internal/dlq/:id` | DLQ detail + associated email, recipients, attempts, transitions |
| `POST` | `/internal/dlq/:id/redrive` | Requeue an `OPEN` `FAILED_TERMINAL` email (`RAW` or `TEMPLATE` with frozen snapshot) via new `PENDING` outbox row |
| `GET` | `/internal/outbox` | List outbox rows (`status`, `queue_name`, pagination) |
| `GET` | `/internal/outbox/:id` | Single outbox row detail |
| `POST` | `/internal/outbox/:id/retry` | Reset `PUBLISH_FAILED` outbox row back to `PENDING` for re-publishing |

---

## Simple Templates (`/internal/templates`)

| Method | Path | Description |
|---|---|---|
| `POST` | `/internal/templates` | Create `TENANT` or `ORGANIZATION` template with `subject_template`, `html_template` / `text_template`, `variable_schema`, `sample_data` |
| `GET` | `/internal/templates` | List templates in scope (`scope_type`, `active`, `search`, `category`, `event_code`, `include_archived`) |
| `GET` | `/internal/templates/:id` | Fetch single template |
| `PATCH` | `/internal/templates/:id` | Update template fields (`name`, `subject_template`, `html_template`, `text_template`, `variable_schema`, `sample_data`, `active`) |
| `DELETE` | `/internal/templates/:id` | Delete template (`409` if referenced by an active bulk job; `ON DELETE SET NULL` preserves historical emails) |
| `POST` | `/internal/templates/:id/archive` | Soft-archive template (`archived_at`, `active = false`) |
| `POST` | `/internal/templates/:id/preview` | Deterministically render subject, HTML (escaped), text, and warnings using supplied or sample data |
| `POST` | `/internal/templates/:id/test-send` | Requires `Idempotency-Key`; queues a real `TEST` email subject to `EMAIL_TEST_SEND_DAILY_LIMIT` |

### Example: Create Template (`POST /internal/templates`)

```json
{
  "scope_type": "TENANT",
  "template_code": "order_confirmation",
  "name": "Order Confirmation",
  "subject_template": "Order #{{orderId}} confirmed",
  "html_template": "<h1>Hi {{customerName}}</h1><p>Order {{orderId}} is confirmed.</p>",
  "text_template": "Hi {{customerName}}, Order {{orderId}} is confirmed.",
  "variable_schema": {
    "type": "object",
    "required": ["customerName", "orderId"],
    "properties": {
      "customerName": { "type": "string" },
      "orderId": { "type": "string" }
    }
  },
  "sample_data": {
    "customerName": "Alice",
    "orderId": "ORD-1001"
  }
}
```

---

## Bulk Email Jobs (`/internal/bulk-jobs`)

| Method | Path | Description |
|---|---|---|
| `POST` | `/internal/bulk-jobs` | Create a `DRAFT` bulk job referencing a `template_code` (`display_name`, `template_code`, optional `chunk_size`) |
| `GET` | `/internal/bulk-jobs` | List bulk jobs in scope |
| `GET` | `/internal/bulk-jobs/:id` | Fetch bulk job status and recipient counters (`total`, `accepted`, `failed`, `cancelled`, `skipped`) |
| `POST` | `/internal/bulk-jobs/:id/recipients` | Upload recipient batch (`recipients: [{ email, name?, data? }]`, max `EMAIL_BULK_MAX_RECIPIENTS_PER_REQUEST`) |
| `POST` | `/internal/bulk-jobs/:id/finalize` | Partition recipients into `email_bulk_chunks` and transition job to `QUEUED` |
| `POST` | `/internal/bulk-jobs/:id/cancel` | Cancel undispatched/pending recipients without touching already-accepted messages |
