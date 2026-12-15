# Architecture & Frozen Contracts (Phase 0)

This document freezes the contracts every later phase builds on. Changing anything here after Phase 1 requires a
note in the phase report.

## 1. Service identity

| Item | Value |
|---|---|
| Directory | `Desktop/service/asynchronous-email-service` |
| Package name | `asynchronous-email-service` |
| Runtime | Node ≥ 20, CommonJS, Express 4, `pg`, `bullmq`, `ioredis`, `zod`, `helmet` (Phase 1); `nodemailer`, `handlebars`, `sanitize-html` (later phases). Logging is a dependency-free JSON logger with central redaction (peer convention), not pino. |
| HTTP port | `9120` (email-api only) |
| Database | PostgreSQL 16, database `triostack_email` |
| Redis | BullMQ prefix `triostack:email` |
| Processes | `email-api`, `email-outbox`, `email-worker`, `email-reconciliation`, `email-webhook-processor` (Phase 10) — selected by `PROCESS_ROLE`, one process per role (see ecosystem.config.js) |

```
src/
  app.js                 Express wiring (no listen)
  server.js              entrypoint, PROCESS_ROLE switch, graceful shutdown
  config/env.js          zod-validated environment
  db/pool.js, migrate.js, migrations/
  middleware/            authenticateInternalToken, tenantScope, requestContext, permissionContext, validate, errorHandler
  routes/ controllers/ services/ repositories/ validators/
  queue/                 connection, queue registry, job ids
  outbox/                publisher loop
  workers/               critical, transactional, bulk, dlq processors
  providers/             provider.interface.js, provider.registry.js, smtp/smtp.adapter.js, future/
  templates/             block compiler, renderer, variable schema
  webhooks/              per-provider verifiers + processors
  utils/                 logger, errors, asyncHandler, email normalization, backoff
tests/                   unit + integration (Docker Postgres/Redis/Mailpit)
docs/
```

## 2. Trust boundary and trusted header contract

Every request to `/internal/*`, `/api/email/*` must carry:

| Header | Required | Rule |
|---|---|---|
| `Authorization: Bearer <token>` | yes | Constant-time compare against `INTERNAL_SERVICE_TOKEN` (caller `bff`) or `INTERNAL_SERVICE_TOKEN_NOTIFICATION` (caller `notification-service`). Evaluated **before** any other middleware. 401 on failure. |
| `X-Tenant-Id` | yes | Numeric string, BIGINT. 403 `INVALID_INTERNAL_CONTEXT` when missing/invalid. |
| `X-Organization-Id` | yes | Numeric string, BIGINT. 403 when missing/invalid. |
| `X-User-Id` | no | Numeric string when present. Absent → `user_id = NULL`. Never defaulted. |
| `X-Software-Id` | no | Stored on records for audit; not used for scoping. |
| `X-Actor-Type` | no | `USER \| SERVICE \| SYSTEM \| SCHEDULED_JOB \| WEBHOOK`. Default: `USER` if `X-User-Id` present, else `SERVICE`. |
| `X-Auth-Type` | no | `user \| tenant` (BFF session kind), stored in audit metadata only. |
| `X-Permission-Mode` / `X-Permission-Codes` | `/api/email/*` only | Same semantics as whatsapp-cloud-api-service: mode `tenant` grants all; mode `user` requires the route's code in the list; missing on `/api/email/*` → 403. Ignored on `/internal/*` (trusted service callers). |
| `X-Request-Id` | no | Echoed in logs and responses; generated (UUID v4) when absent. |
| `Idempotency-Key` | send/bulk/redrive | 1–200 printable ASCII. **Required** for `POST /internal/emails` (Phase 2) and `POST /internal/emails/bulk`. |

`req.internalContext = { tenantId, organizationId, userId|null, softwareId|null, actorType, authType, permissionMode, permissionCodes, idempotencyKey, caller, requestId }` (frozen) is the only source of
ownership inside the service. Body/query `tenant_id`/`organization_id` are rejected with 400 if present.

Webhooks carry no internal token, no `X-Tenant-Id`/`X-Organization-Id`, and are never routed through the BFF; each
provider adapter verifies its own signature and the event is matched to a message only through `provider_message_id` →
`email_messages` — never by recipient email alone. See `docs/phase-10-webhooks-suppressions.md` for the full model.

> **Correction (Phase 10):** this section originally sketched the webhook path as `/webhooks/email/:provider` with
> tenant resolved solely from `provider_message_id`. The Phase 10 spec required something stronger — the tenant/org
> must be known *before* the body is parsed, so the correct signing secret can be selected for signature verification.
> The shipped shape is `POST /webhooks/providers/:providerCode/:providerConfigId`: ownership is resolved from the
> `provider_config_id` in the URL (the one legitimate id-only, unscoped lookup in this codebase — see
> `providerConfig.repository.js#findByIdForWebhookUnscoped`), and `provider_message_id` is used only afterward, to
> match the *event* to a specific message/recipient. This is a deliberate, documented correction of the Phase 0 draft,
> not an unnoticed drift.

## 3. Response envelope

```json
// success
{ "success": true, "message": "optional", "data": { ... } }
// list
{ "success": true, "data": { "items": [...], "page": 1, "limit": 25, "total": 240 } }
// failure (Phase 1 final form: error object, matching the legacy email-service shape the BFF already flattens)
{ "success": false, "error": { "code": "VALIDATION_ERROR", "message": "…", "details": [ { "path": "recipients.0.email", "message": "…" } ], "requestId": "…" } }
```

Response headers: `X-Request-Id` always; `Idempotent-Replay: true` when an idempotent request was replayed.

## 4. Error taxonomy

| HTTP | code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | zod validation, malformed JSON, forbidden body scope fields |
| 401 | `UNAUTHENTICATED` | missing/invalid internal token |
| 403 | `INVALID_INTERNAL_CONTEXT` | missing/invalid `X-Tenant-Id`/`X-Organization-Id` or malformed optional headers |
| 413 | `PAYLOAD_TOO_LARGE` | body over `HTTP_BODY_LIMIT` |
| 403 | `PERMISSION_DENIED` | permission code absent (`/api/email/*`) |
| 404 | `NOT_FOUND` | record not in caller's tenant/org (never reveals other-tenant existence) |
| 409 | `CONFLICT` | state conflict (publish a non-draft, cancel after submission, duplicate template code) |
| 409 | `IDEMPOTENCY_CONFLICT` | same key, different payload fingerprint |
| 422 | `UNPROCESSABLE` | template variable missing/typed wrong, recipient suppressed by policy, provider/sender inactive |
| 429 | `RATE_LIMITED` | per-tenant submission limits (Phase 13) |
| 502 | `PROVIDER_ERROR` | provider test-connection failure |
| 503 | `SERVICE_NOT_READY` / `DATABASE_UNAVAILABLE` / `REDIS_UNAVAILABLE` / `QUEUE_UNAVAILABLE` | `/ready` and durable write paths |
| 500 | `INTERNAL_ERROR` | unexpected |

## 5. Status taxonomy (frozen)

| Entity | Values |
|---|---|
| `email_messages.status` | `QUEUED` → `PROCESSING` → `RETRY_WAIT` → `ACCEPTED` → `DELIVERED` / `PARTIALLY_DELIVERED`; terminal: `BOUNCED`, `COMPLAINED`, `FAILED_TERMINAL`, `CANCELLED`, `SUPPRESSED`; ambiguous: `DELIVERY_UNKNOWN` |
| `email_messages.classification` | `STANDARD`, `TEST`, `BULK` |
| `email_messages.priority` | `critical`, `transactional`, `bulk` → queue `email-<priority>` |
| `email_recipients.status` | `PENDING`, `ACCEPTED`, `DELIVERED`, `BOUNCED`, `COMPLAINED`, `FAILED`, `SUPPRESSED`, `CANCELLED`, `UNKNOWN` |
| `email_delivery_attempts.result` | `SUCCESS`, `RETRYABLE_FAILURE`, `PERMANENT_FAILURE`, `AMBIGUOUS` |
| `email_delivery_attempts.error_class` | `RETRYABLE`, `PERMANENT`, `AMBIGUOUS`, `POLICY` |
| `email_outbox.status` | `PENDING`, `PUBLISHED`, `PUBLISH_FAILED` (after `EMAIL_OUTBOX_MAX_PUBLISH_ATTEMPTS`; still re-claimable by operator), `CANCELLED` (voided by cancellation, row kept) |
| `email_dlq_entries.status` | `OPEN`, `REDRIVEN`, `RESOLVED` |
| `email_bulk_jobs.status` | `CREATED`, `VALIDATING`, `QUEUED`, `PROCESSING`, `PARTIALLY_COMPLETED`, `COMPLETED`, `CANCELLING`, `CANCELLED`, `FAILED_TERMINAL` |
| `email_bulk_chunks.status` | `PENDING`, `QUEUED`, `PROCESSING`, `COMPLETED`, `PARTIALLY_COMPLETED`, `FAILED`, `CANCELLED` |
| `email_templates.status` | `DRAFT`, `PUBLISHED`, `ARCHIVED` |
| `email_templates.scope_type` / `email_layouts.scope_type` | `PLATFORM`, `TENANT`, `ORGANIZATION` (Phase 7, explicit -- never a fake tenant scope) |
| `email_template_versions.version_status` | `DRAFT`, `PUBLISHED`, `SUPERSEDED`, `ARCHIVED` (Phase 7; content of a `PUBLISHED` row is immutable, DB-trigger enforced) |
| `email_sender_identities.verification_status` | `UNVERIFIED`, `PENDING`, `VERIFIED`, `FAILED` |
| `email_suppressions.reason` | `BOUNCE`, `COMPLAINT`, `MANUAL`, `BLOCKED`, `UNSUBSCRIBED`, `POLICY` |
| `actor_type` | `USER`, `SERVICE`, `SYSTEM`, `SCHEDULED_JOB`, `WEBHOOK` |
| provider types (catalog) | `SMTP` (implemented and seeded, Phase 4); `SES`, `RESEND`, `SENDGRID` are future-only — not seeded, not registered in `provider.registry.js`, no adapter exists |

Every message status change is recorded in `email_status_transitions` (from, to, reason, actor_type, user_id, at).

## 6. Environment variables (service)

| Variable | Default | Purpose |
|---|---|---|
| `NODE_ENV` | `development` | |
| `PORT` | `9120` | email-api listen port |
| `PROCESS_ROLE` | `email-api` | `email-api` / `email-outbox` / `email-worker` / `email-reconciliation` (one process per role; Phase 4 implements `email-reconciliation`) |
| `SERVICE_NAME` | `asynchronous-email-service` | logs |
| `HTTP_BODY_LIMIT` / `HTTP_REQUEST_TIMEOUT_MS` / `SHUTDOWN_TIMEOUT_MS` / `READINESS_CHECK_TIMEOUT_MS` / `STARTUP_DEPENDENCY_TIMEOUT_MS` | `1mb` / `30000` / `15000` / `2000` / `5000` | HTTP hardening + lifecycle (Phase 1) |
| `DATABASE_CONNECT_TIMEOUT_MS` | `5000` | |
| `LOG_LEVEL` | `info` | pino |
| `DATABASE_URL` | — (required) | `postgres://…/triostack_email` |
| `DATABASE_POOL_MAX` | `10` | |
| `REDIS_URL` | — (required) | `redis://127.0.0.1:6390` |
| `REDIS_KEY_PREFIX` | `triostack:email` | BullMQ prefix |
| `INTERNAL_SERVICE_TOKEN` | — (required) | BFF caller token; must equal BFF `ASYNC_EMAIL_SERVICE_API_TOKEN` |
| `INTERNAL_SERVICE_TOKEN_NOTIFICATION` | unset | optional second caller identity |
| `SECRET_ENCRYPTION_KEY` | — (required) | 64 hex chars, AES-256-GCM for provider credentials |
| `EMAIL_OUTBOX_POLL_INTERVAL_MS` | `1000` | publisher loop |
| `EMAIL_OUTBOX_BATCH_SIZE` | `100` | rows claimed per loop (`FOR UPDATE SKIP LOCKED`) |
| `EMAIL_OUTBOX_MAX_PUBLISH_ATTEMPTS` | `50` | before `PUBLISH_FAILED` |
| `EMAIL_WORKER_CONCURRENCY_CRITICAL` | `5` | |
| `EMAIL_WORKER_CONCURRENCY_TRANSACTIONAL` | `10` | |
| `EMAIL_WORKER_CONCURRENCY_BULK` | `5` | (`EMAIL_BULK_WORKER_CONCURRENCY` alias) |
| `EMAIL_RETRY_MAX_ATTEMPTS` | `6` | |
| `EMAIL_RETRY_BASE_DELAY_MS` | `30000` | attempt 2 delay |
| `EMAIL_RETRY_MAX_DELAY_MS` | `7200000` | 2 h cap |
| `EMAIL_RETRY_JITTER_MS` | `15000` | uniform random 0..jitter |
| `EMAIL_PROVIDER_RATE_LIMIT_MAX` / `_DURATION_MS` | `60` / `1000` | bulk worker limiter (per process) |
| `EMAIL_BULK_CHUNK_SIZE` | `250` | recipients per chunk job |
| `EMAIL_BULK_MAX_RECIPIENTS` | `50000` | per bulk request |
| `EMAIL_MAX_RECIPIENTS_PER_MESSAGE` | `50` | to+cc+bcc on single send |
| `EMAIL_RENDER_MAX_HTML_BYTES` (Phase 7) | `512000` | rendered HTML size cap, enforced by `templateRenderer.js` (rejected at publish/send, warned at preview) |
| `EMAIL_TEMPLATE_LIST_DEFAULT_LIMIT` (Phase 7) | `50` | `GET /internal/templates` default page size |
| `EMAIL_TEMPLATE_LIST_MAX_LIMIT` (Phase 7) | `200` | `GET /internal/templates` page-size cap |
| `EMAIL_BULK_ARCHIVE_MAX_IDS` | `500` | per bulk-archive/delete request |
| `EMAIL_WEBHOOK_SECRET_SES` / `_RESEND` / `_SENDGRID` | unset | verifier secrets (Phase 10) |
| `EMAIL_TEST_SEND_DAILY_LIMIT` | `100` | per org -- **not implemented in Phase 7** (see docs/phase-7-template-backend.md "Deviations"); test-send is currently bounded only by general recipient/idempotency limits |
| `EMAIL_PROCESSING_STALE_MS` (Phase 4) | `300000` | a `PROCESSING` email older than this (by `updated_at`) is a reconciliation candidate |
| `EMAIL_RECONCILIATION_POLL_INTERVAL_MS` (Phase 4) | `60000` | `email-reconciliation` role poll loop |
| `EMAIL_PROVIDER_TRANSPORT_CACHE_SIZE` (Phase 4) | `50` | bounded SMTP transport cache, LRU-evicted |
| `EMAIL_PROVIDER_TEST_TIMEOUT_MS` (Phase 4) | `10000` | provider connection test (`POST /internal/providers/:id/test`) timeout |

BFF: `ASYNC_EMAIL_SERVICE_URL`, `ASYNC_EMAIL_SERVICE_API_TOKEN`, `ASYNC_EMAIL_SERVICE_TIMEOUT_MS=15000`.
Frontend: **nothing** (BFF URL only).

## 7. Redis / BullMQ namespace and job ids

| Queue | Name | Job name | Job id |
|---|---|---|---|
| critical | `email-critical` | `send-email` | `email-<email_id>` (first attempt), `email-<email_id>-retry-<attempt_no>` (each retry cycle) |
| transactional | `email-transactional` | `send-email` | same scheme as critical |
| bulk | `email-bulk` | `send-bulk-chunk` | `bulk-chunk-<chunk_id>` |
| dlq | `email-dlq` | `dlq-notify` | `dlq-<dlq_entry_id>` |

Hyphen-delimited, **not** colon-delimited (`config/queues.js`'s `buildJobId`). BullMQ's own `Job` constructor rejects a
custom `jobId` containing a single `:` (`split(':').length !== 3` throws `"Custom Id cannot contain :"` — the exemption
is reserved for BullMQ's internal 3-segment repeatable-job ids, not application ids). The original Phase 1/2 draft of
this table used colons; that was never exercised against real BullMQ until Phase 3 actually called `Queue.add()`, and
was corrected here once discovered — see `docs/phase-3-queue-reliability.md` "BullMQ job id scheme".

BullMQ ignores a second `add()` with an existing job id while the job is waiting/active/delayed; combined with the
outbox `PUBLISHED` mark this gives at-least-once publish with idempotent execution. Each retry cycle gets its own
outbox row and its own never-reused job id (attempt numbers only increase), so a retry can never collide with a
still-cached completed job from an earlier attempt. Workers additionally re-check the DB status before calling a
provider (a `CANCELLED` or already-final row is never re-sent).

Redis outage: the publisher backs off and rows stay `PENDING`; the API keeps accepting (202) because it never touches
Redis. `/ready` reports `redis: down` so operators can see it.

## 8. Idempotency rules

- Scope of a key: `(tenant_id, organization_id, idempotency_key, operation)`; stored in `email_idempotency_keys` with a
  SHA-256 fingerprint of the canonical request body and the resulting resource id.
- Same key + same fingerprint → same `email_id` + current status, `Idempotent-Replay: true`, HTTP 200 (first acceptance is 202).
- Same key + different fingerprint → 409 `IDEMPOTENCY_CONFLICT`.
- Keys expire after 30 days (retention job, Phase 13); `email_messages.idempotency_key` also carries a partial unique index as a hard guard.
- Notification Service convention: `notification-delivery:<notificationDeliveryId>`.
- BFF: forwards a browser-supplied `Idempotency-Key` for sends/test-sends/bulk; generates none itself for reads.

## 9. Retry policy (frozen)

`delay(attempt) = min(base × 2^(attempt−2), max) + U(0, jitter)` for attempt ≥ 2; attempt 1 immediate.
With defaults: 0, 30 s, 60 s→ *note*: to match the report's schedule (30 s, 2 min, 10 min, 30 min, 2 h) the classifier
uses an explicit schedule table `[0, 30000, 120000, 600000, 1800000, 7200000]` and falls back to the formula beyond
it. After attempt 6 → `FAILED_TERMINAL` + DLQ row. Retries are implemented by the worker (job re-enqueued with `delay`),
not by BullMQ `attempts`, so the attempt row and `next_retry_at` are persisted before the job is re-queued.

## 10. Migration / rollback strategy

- Forward migrations `NNN_name.sql`, reversible pairs `NNN_name.down.sql`; `npm run migrate` / `npm run migrate:down` (one step).
- Additive-only across phases: no column drops until Phase 13 retention review.
- Rollback of the service = stop PM2 processes; committed outbox rows survive and resume when restarted.
- Legacy service remains untouched through Stage G; the BFF keeps `/api/emails/send` and `EMAIL_SERVICE_*` env until every caller is confirmed migrated.

## 11. Confirmation: old service untouched

No file under the BFF, frontend, or any legacy service was modified in Phase 0. The legacy `email-service` (port 4000,
`/api/v1/emails/send`) is out of scope for modification in every phase before Stage G.
