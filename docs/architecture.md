# System Architecture

## 1. Layered Design & Separation of Responsibilities

The codebase follows a clean layered Node.js architecture where HTTP transport, validation, business logic, database queries, and SMTP execution live in distinct modules:

1. **Routes & Middleware (`src/routes/`, `src/middleware/`):** Authentication, trusted BFF context parsing, caller gating, request schema validation, and rate limiting.
2. **Controllers (`src/controllers/`):** Thin HTTP adapters extracting `req.internalContext`, `req.validatedBody`/`req.validatedQuery`, and `req.requestId` and returning consistent `{ success, data }` envelopes.
3. **Services (`src/services/`):** Business workflows, transaction orchestration, idempotency reservation, template lifecycle, outbox publishing, retry recording, DLQ redrive, bulk chunking, and crash reconciliation.
4. **Repositories (`src/repositories/`):** Parameterized SQL queries using `pg`, enforcing `tenant_id` and `organization_id` filters in every scoped statement.
5. **Execution & Provider Adapter (`src/execution/`, `src/providers/smtp/`):** Isolates Nodemailer SMTP mechanics and error normalization (`smtpErrorNormalizer.js`) from worker/database state transitions.

---

## 2. Five Runtime Roles

Every process runs the same codebase (`src/server.js`) and selects its behavior from `PROCESS_ROLE` (`src/roles/index.js`):

| Role | Module | Responsibilities |
|---|---|---|
| `email-api` | `src/roles/api.role.js` | Serves Express HTTP endpoints (`/health`, `/ready`, `/internal/*`), applies per-(tenant, org) rate limit, commits email/template/bulk DB records. |
| `email-outbox` | `src/roles/outbox.role.js` | Polls `email_outbox` (`PENDING` rows due now) and publishes BullMQ jobs into Redis (`outboxPublisher.service.js`). |
| `email-worker` | `src/roles/worker.role.js` | Runs BullMQ workers for `email-critical`, `email-transactional`, and `email-bulk`, enforces global SMTP rate limit (`smtpRateLimit.service.js`), sends via Nodemailer (`smtpEmailExecutor.js`), and persists attempt outcomes (`deliveryAttempt.service.js`). |
| `email-bulk-worker` | `src/roles/bulkWorker.role.js` | Dispatches finalized `email_bulk_chunks` into BullMQ and processes each recipient chunk through `emailAcceptance.service.js`. |
| `email-reconciliation` | `src/roles/reconciliation.role.js` | Periodically resolves stale `PROCESSING` rows (crash recovery), requeues stale `QUEUED` backlog rows, and deletes expired `email_idempotency_keys`. |

---

## 3. Authoritative PostgreSQL vs. Transient Redis/BullMQ

- **PostgreSQL is the source of truth.** Acceptance writes `email_messages`, `email_recipients`, `email_status_transitions`, `email_idempotency_keys`, and `email_outbox` inside one ACID transaction.
- **Redis/BullMQ is execution & throttling only.** BullMQ job payloads (`{ emailId, tenantId, organizationId, queueName, outboxId }`) act as pointers; the worker always reloads the authoritative row from PostgreSQL before sending.
- **Resilience during Redis outage:** If Redis goes down, `email-api` continues accepting and committing emails to PostgreSQL (`tenantRateLimit.service.js` fails open), and `email-outbox` backs off failed publish attempts (`email_outbox.attempt_count` / `next_attempt_at`) until Redis recovers.

---

## 4. Queues & Deterministic Job IDs (`src/config/queues.js`)

| Priority | Queue Name | Worker Role |
|---|---|---|
| `critical` | `email-critical` | `email-worker` (`send-email`) |
| `transactional` | `email-transactional` | `email-worker` (`send-email`) |
| `bulk` | `email-bulk` | `email-worker` (`send-email`) & `email-bulk-worker` (`send-bulk-chunk`) |

Deterministic hyphenated job IDs prevent duplicate BullMQ jobs during outbox recovery:
- First send attempt: `email-<emailId>`
- Retry & DLQ redrive attempts: `email-<emailId>-retry-<attemptNo>`
- Bulk chunk: `bulk-chunk-<chunkId>`

---

## 5. Email State Lifecycle

```mermaid
stateDiagram-v2
    [*] --> QUEUED: Email accepted in DB transaction
    QUEUED --> CANCELLED: Pre-send cancel
    QUEUED --> PROCESSING: Worker claims row
    PROCESSING --> ACCEPTED: SMTP 250 OK
    PROCESSING --> RETRY_WAIT: Retryable error (budget remaining)
    PROCESSING --> FAILED_TERMINAL: Permanent error or retry exhaustion -> DLQ OPEN
    PROCESSING --> DELIVERY_UNKNOWN: Ambiguous SMTP drop or crash after submission_started_at
    RETRY_WAIT --> CANCELLED: Cancel before retry claim
    RETRY_WAIT --> PROCESSING: Next retry worker claims row
    FAILED_TERMINAL --> RETRY_WAIT: Manual DLQ redrive
```

---

## 6. Retry Classification & Backoff Schedule

`src/retry/retryClassifier.js` maps provider and network errors into four mutually exclusive classes:
1. `AMBIGUOUS` — Connection lost mid-DATA or post-submission timeout -> transitions to `DELIVERY_UNKNOWN` (never auto-retried).
2. `POLICY` — Policy block (`INVALID_TENANT_SCOPE`, `UNAUTHORIZED_RAW_SEND`) -> terminal, no retry.
3. `PERMANENT` — Invalid recipient, auth error (`EAUTH`/535), `5xx` permanent rejections -> `FAILED_TERMINAL` + `email_dlq_entries` (`OPEN`).
4. `RETRYABLE` — `ETIMEDOUT`, `ECONNREFUSED`, `ECONNRESET`, SMTP `4xx`, or `SMTP_RATE_LIMITED` -> `RETRY_WAIT` + scheduled retry outbox row.

Default retry schedule (`src/retry/retrySchedule.js`, `SCHEDULE_MS`) for `EMAIL_RETRY_MAX_ATTEMPTS = 6` plus uniform random jitter `[0, EMAIL_RETRY_JITTER_MS]` (`15s` default):
- Attempt 1: immediate (`0 ms`)
- Attempt 2: `30s` + jitter
- Attempt 3: `2m` + jitter
- Attempt 4: `10m` + jitter
- Attempt 5: `30m` + jitter
- Attempt 6: `2h` + jitter
- Exhausted after attempt 6: `FAILED_TERMINAL` + `email_dlq_entries` (`OPEN`)

Beyond index 5, `src/retry/retryPolicy.js` computes `min(EMAIL_RETRY_BASE_DELAY_MS * 2^(attemptNo - 2), EMAIL_RETRY_MAX_DELAY_MS) + jitter`.

---

## 7. Rate Limiting Architecture

1. **Tenant API Admission Throttle (`src/services/tenantRateLimit.service.js`):** Optional (`EMAIL_TENANT_RATE_LIMIT_ENABLED`), keyed per `(tenant_id, organization_id)`. Rejects bursts with `429 EMAIL_RATE_LIMITED` + `Retry-After` header.
2. **Global SMTP Sending Rate Limit (`src/services/smtpRateLimit.service.js`):** Enabled by default (`EMAIL_SMTP_RATE_LIMIT_ENABLED=true`), shares a single Redis Lua token bucket (`${REDIS_KEY_PREFIX}:smtp:global:minute`) across all worker processes and priority queues (`email-critical`, `email-transactional`, `email-bulk`). Checked before `markSubmissionStartedInScope`, returning `RETRYABLE_FAILURE` (`SMTP_RATE_LIMITED`) so throttled sends use standard backoff without touching `submission_started_at`.
3. **Test-Send Daily Cap (`src/services/templateTestSend.service.js`):** PostgreSQL-enforced limit (`EMAIL_TEST_SEND_DAILY_LIMIT`) per `(tenant_id, organization_id)` over trailing 24 hours (`429 RATE_LIMITED`).

Both Redis rate limiters use `src/services/redisRateLimiter.js` and **fail open** (`degraded: true`) when Redis is unreachable so Redis glitches never halt email delivery.

---

## 8. Security & Ambiguous Delivery Safeguards

- Untrusted client `sender_identity_id`, `provider_config_id`, and `attachments` fields are rejected with `400 VALIDATION_ERROR`.
- Outgoing `From` address is controlled solely by server env (`SMTP_FROM_EMAIL`, `SMTP_FROM_NAME`).
- SMTP TLS respects `SMTP_SECURE`, `SMTP_REQUIRE_TLS`, `SMTP_TLS_SERVERNAME`, and `SMTP_TLS_REJECT_UNAUTHORIZED`.
- `src/logging/redaction.js` strips tokens, passwords, HTML bodies, and template variables from structured logs.
- **Ambiguity Guarantee:** SMTP `250 OK` confirms relay acceptance (`ACCEPTED`), **not** inbox delivery. This simplified service intentionally has no webhook bounce/complaint pipeline.
