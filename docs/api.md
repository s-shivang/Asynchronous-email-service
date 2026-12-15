# API Route Map

Base URL (local): `http://127.0.0.1:9120`. All routes except `/health`, `/ready`, `/webhooks/*` require the trusted header
contract in `architecture.md §2`. Permission codes apply to `/api/email/*` only (via `X-Permission-Mode/Codes`).

## Health

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | liveness `{ status:"ok", service, role, version }` |
| GET | `/ready` | checks DB (`SELECT 1`), Redis ping, migration state; 503 when any is down |

## Internal (trusted service callers: BFF, Notification Service)

| Method | Path | Phase | Notes |
|---|---|---|---|
| POST | `/internal/emails` | 2 | 202 `{ email_id, status:"QUEUED" }` after durable commit. Body: `event_code?`, `template_code` **or** restricted raw `{ subject, html?, text? }` (raw allowed only for callers listed in `EMAIL_RAW_SEND_CALLERS`), `recipients[{type,email,name?}]`, `data{}`, `priority`, `sender_identity_id?`, `provider_config_id?`, `reply_to?`, `classification?`, `metadata?`. Never accepts `password`. |
| GET | `/internal/emails/:id` | 2 | scoped status + recipients |
| POST | `/internal/emails/:id/cancel` | 2 | 200 only when status ∈ QUEUED/RETRY_WAIT; 409 otherwise |
| POST | `/internal/emails/bulk` | Bulk | 202 `{ bulk_job_id, status:"QUEUED" }`; `Idempotency-Key` required |
| GET | `/internal/emails/bulk/:bulkJobId` | Bulk | counts + status |
| POST | `/internal/emails/bulk/:bulkJobId/cancel` | Bulk | best effort → `CANCELLING` |

## Management (`/api/email/*`, BFF-only)

| Method | Path | Permission | Phase |
|---|---|---|---|
| GET | `/api/email/messages` | `email_delivery.view` | 6 |
| GET | `/api/email/messages/:id` | `email_delivery.view` | 6 |
| POST | `/api/email/messages/:id/cancel` | `email_delivery.view` + `email_dlq.manage` | 6 |
| POST | `/api/email/messages/:id/redrive` | `email_dlq.manage` | 6 |
| POST | `/api/email/messages/bulk-archive` | `email_messages.bulk_archive` | Bulk |
| POST | `/api/email/messages/bulk-delete` | `email_messages.bulk_delete` | Bulk |
| POST | `/api/email/send` | `email_templates.test_send` *(interim: mirrors legacy modal send; final code decided in Phase 12)* | 12 |
| GET | `/api/email/dlq` | `email_dlq.manage` | 6 |
| GET | `/api/email/dlq/:id` | `email_dlq.manage` | 6 |
| POST | `/api/email/dlq/:id/redrive` | `email_dlq.manage` | 6 |
| POST | `/api/email/dlq/:id/resolve` | `email_dlq.manage` | 6 |
| GET/POST | `/api/email/providers` | `email_providers.manage` (GET also allowed with `email_templates.view` for pickers, redacted) | 4 |
| GET/PATCH/DELETE | `/api/email/providers/:id` | `email_providers.manage` (DELETE = archive) | 4 |
| POST | `/api/email/providers/:id/test` | `email_providers.manage` | 4 |
| GET/POST | `/api/email/senders` | `email_senders.manage` (GET also with `email_templates.view`) | 4 |
| GET/PATCH/DELETE | `/api/email/senders/:id` | `email_senders.manage` | 4 |
| POST | `/api/email/senders/:id/verify` | `email_senders.manage` | 9 |
| GET/POST | `/api/email/templates` | `email_templates.view` / `email_templates.create` | 7 |
| GET/PATCH | `/api/email/templates/:id` | `email_templates.view` / `email_templates.edit` | 7 |
| POST | `/api/email/templates/:id/preview` | `email_templates.view` | 7 |
| POST | `/api/email/templates/:id/test-send` | `email_templates.test_send` | 7 |
| POST | `/api/email/templates/:id/publish` | `email_templates.publish` | 7 |
| POST | `/api/email/templates/:id/rollback` | `email_templates.publish` | 7 |
| GET | `/api/email/templates/:id/versions` | `email_templates.view` | 7 |
| GET | `/api/email/templates/:id/versions/:versionId` | `email_templates.view` | 7 |
| POST | `/api/email/templates/:id/archive` | `email_templates.publish` | 7 |
| POST | `/api/email/templates/bulk-archive` | `email_templates.publish` | 7 |
| GET/POST | `/api/email/layouts` | `email_templates.view` / `email_templates.edit` | 7 |
| GET/PATCH | `/api/email/layouts/:id`, POST `/publish` | `email_templates.edit` / `publish` | 7 |
| GET/POST | `/api/email/suppressions` | `email_delivery.view` / `email_dlq.manage` | 10 |
| DELETE | `/api/email/suppressions/:id` | `email_dlq.manage` (deactivate) | 10 |
| GET | `/api/email/bulk-jobs` | `email_delivery.view` | Bulk |
| POST | `/api/email/bulk-jobs` | `email_bulk.send` | Bulk |
| GET | `/api/email/bulk-jobs/:id` | `email_delivery.view` | Bulk |
| GET | `/api/email/bulk-jobs/:id/recipients` | `email_delivery.view` | Bulk |
| POST | `/api/email/bulk-jobs/:id/cancel` | `email_bulk.cancel` | Bulk |
| GET | `/api/email/stats/overview` | `email_delivery.view` | 9 |

List query allow-list (`/api/email/messages`): `page`, `limit` (≤100), `search`, `status`, `classification`, `priority`,
`provider`, `template_id`, `recipient`, `date_from`, `date_to`, `include_archived`, `sort_by`, `sort_order`.

## Webhooks

| Method | Path | Notes |
|---|---|---|
| POST | `/webhooks/email/:provider` | raw body, provider verifier (SES SNS signature, Resend Svix, SendGrid ECDSA); `:provider` must exist in catalog and `supports_webhook`; 202 on accepted, 401 on bad signature, 200 on duplicate |

## BFF → service mapping

| BFF (`/api/email/...`) | Service |
|---|---|
| everything above under `/api/email/*` | identical path |
| `/api/email/delivery[/…]` | `/api/email/messages[/…]` (alias per report) |
| `/api/email/send` | `/internal/emails` (BFF sets `X-Actor-Type: USER`) |

Frontend (per product prefix):
`/<product>/settings/communications/email` → redirect to `templates`;
`…/templates`, `…/templates/new`, `…/templates/:id`, `…/templates/:id/versions`, `…/providers`, `…/senders`,
`…/delivery`, `…/dlq`, `…/bulk-jobs`, `…/bulk-jobs/:id`.
