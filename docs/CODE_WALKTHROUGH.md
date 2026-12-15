# Code Walkthrough: Requests, Failures & Recovery

This document traces an email request step-by-step through actual files and functions in the codebase, followed by walkthroughs of failure and edge-case scenarios.

---

## Walkthrough 1: Happy Path (BFF -> API -> Postgres -> Outbox -> BullMQ -> Worker -> Mailpit)

### Stage 1: Request Arrives at Express (`email-api`)
- **File & Function:** `src/app.js` -> `createApp`
- **Input:** `POST /internal/emails` with headers `Authorization: Bearer ...`, `X-Tenant-Id`, `X-Organization-Id`, `Idempotency-Key`
- **Responsibility:** Parses JSON (up to `HTTP_BODY_LIMIT`), sets `req.requestId`, attaches child logger, mounts `createInternalAuth`, `trustedScope`, and `createInternalEmailRoutes`.
- **On failure:** Invalid JSON or size violation triggers `errorHandler` (`src/middleware/errorHandler.middleware.js`).

### Stage 2: Authentication & Scope Validation
- **Files & Functions:**
  - `src/middleware/internalAuth.middleware.js` -> `createInternalAuth`
  - `src/middleware/trustedScope.middleware.js` -> `trustedScope`
  - `src/middleware/requireCaller.middleware.js` -> `requireCaller("bff")`
  - `src/middleware/validate.middleware.js` -> `validateBody`, `requireIdempotencyKey`
- **Input:** Raw HTTP headers & body
- **Output:** Populates `req.internalCaller = "bff"`, frozen `req.internalContext`, and `req.validatedBody` (`buildSendEmailSchema`).
- **Why necessary:** Guarantees untrusted callers fail closed (`401`/`403`) before touching PostgreSQL, and rejects removed fields (`sender_identity_id`, `provider_config_id`, `attachments`) with `400 VALIDATION_ERROR`.

### Stage 3: Admission Rate Limit, Template Freezing & Database Transaction
- **File & Function:** `src/services/emailAcceptance.service.js` -> `accept`
- **Steps inside `accept`:**
  1. `tenantRateLimitService.enforce(...)` checks optional per-(tenant, org) admission limit.
  2. `assertRawSendAllowed(scope, contentMode)` ensures `RAW` bodies are permitted only for `EMAIL_RAW_SEND_CALLERS` (`422 UNPROCESSABLE` otherwise).
  3. If `TEMPLATE` mode, `resolveAndRenderTemplate` looks up the active `ORGANIZATION` or `TENANT` template via `templateResolver.resolve(...)` and renders `subject`, `html`, and `text` using `renderTemplate(..., { mode: "send" })`.
  4. `db.withTransaction(async (client) => { ... })`:
     - Calls `reserveIdempotencyKey(...)` (`src/services/idempotencyReservation.js`).
     - Inserts `email_messages` (`status = 'QUEUED'`, frozen rendered content).
     - Inserts normalized rows into `email_recipients`.
     - Appends `(NULL -> QUEUED)` to `email_status_transitions`.
     - Inserts `email_outbox` (`status = 'PENDING'`, `job_id = 'email-<id>'`).
     - Links `email_id` back onto `email_idempotency_keys` (`attachEmailInScope`).
- **Output:** Controller (`src/controllers/internalEmail.controller.js` -> `send`) returns HTTP `202` `{ success: true, data: { email_id, status: "QUEUED", replayed: false } }`.

### Stage 4: Outbox Publishing (`email-outbox`)
- **Files & Functions:**
  - `src/roles/outbox.role.js`
  - `src/services/outboxPublisher.service.js` -> `tick`, `publishOne`
- **Responsibility:** Polls `repositories.outbox.claimPending(db, ...)` with stale-claim leasing (`EMAIL_OUTBOX_CLAIM_STALE_MS`). For each claimed row, calls `queues.get(row.queue_name).add(row.job_name, jobPayload, { jobId: row.job_id })`, then calls `repositories.outbox.markPublished(db, ...)`.
- **Why necessary:** Eliminates the Postgres-to-Redis dual-write race cleanly.

### Stage 5: Worker Claim, Global SMTP Rate Limit & Delivery (`email-worker`)
- **Files & Functions:**
  - `src/services/emailWorker.service.js` -> `processJob`
  - `src/execution/smtpEmailExecutor.js` -> `execute`
  - `src/services/smtpRateLimit.service.js` -> `consume`
  - `src/providers/smtp/smtp.adapter.js` -> `createSmtpAdapter` -> `send`
  - `src/services/deliveryAttempt.service.js` -> `success`
- **Flow:**
  1. `emailWorker.service.js` validates `job.data` via `parseEmailJobPayload`, then runs `db.withTransaction` to atomically claim the email (`WHERE status IN ('QUEUED', 'RETRY_WAIT')` -> `PROCESSING`, `attempt_count + 1`) and insert a started `email_delivery_attempts` row.
  2. `smtpEmailExecutor.execute` checks `smtpRateLimitService.consume()`.
  3. Calls `repositories.emails.markSubmissionStartedInScope` to stamp `submission_started_at = now()`.
  4. Sends mail via `smtpAdapter.send(...)` using server env `SMTP_FROM_EMAIL` / `SMTP_FROM_NAME`.
  5. On SMTP `250 OK`, `deliveryAttemptService.success` completes the attempt row, updates `email_messages.status` to `ACCEPTED`, marks `email_recipients` as `ACCEPTED`, and appends `PROCESSING -> ACCEPTED` to `email_status_transitions`.

---

## Walkthrough 2: Duplicate Request with Same `Idempotency-Key`

1. First `POST /internal/emails` computes canonical SHA-256 hash (`buildLogicalDefinition` + `hashCanonical`) and inserts into `email_idempotency_keys` (`status 202`).
2. Client retries with the exact same `Idempotency-Key` and body:
   - `reserveIdempotencyKey` catches unique conflict in `insertIfAbsent`, locks the reservation row with `SELECT ... FOR UPDATE` (`findForUpdateInScope`).
   - Checks `existing.request_hash === requestHash` -> returns `{ replay: true, message }`.
   - Controller sets response header `Idempotent-Replay: true` and returns HTTP `200` with the original `email_id`.
3. Client reuses the same key with a **different** body:
   - `existing.request_hash !== requestHash` -> throws `AppError.idempotencyConflict` (`409 IDEMPOTENCY_CONFLICT`).
4. Concurrent identical requests arriving simultaneously serialize behind `SELECT ... FOR UPDATE` on the reservation row — only one email is created.

---

## Walkthrough 3: Temporary SMTP Failure (Retry & Backoff)

1. `smtpAdapter.send` encounters `ECONNREFUSED` / `ETIMEDOUT` / SMTP `421`.
2. `smtp.errorNormalizer.js` (`normalizeSmtpError`) wraps it into `ProviderError`.
3. `smtpEmailExecutor.js` calls `classify(error)` (`src/retry/retryClassifier.js`), returning `{ errorClass: "RETRYABLE", retryable: true }` -> executor returns `RETRYABLE_FAILURE`.
4. `deliveryAttemptService.retryableFailure` checks `retryPolicy.nextRetry(attemptNo)` (`attemptNo < EMAIL_RETRY_MAX_ATTEMPTS`):
   - Completes `email_delivery_attempts` with `result = 'RETRYABLE_FAILURE'`.
   - Moves `email_messages.status` to `RETRY_WAIT` with `next_retry_at = now() + delayMs`.
   - Inserts a **new** `email_outbox` row with `available_at = next_retry_at` and deterministic `job_id = 'email-<id>-retry-<nextAttempt>'` (`buildJobId.emailRetry`).
5. When `next_retry_at` arrives, `email-outbox` picks up the row and schedules the next attempt.

---

## Walkthrough 4: Permanent Failure & DLQ Redrive

1. On SMTP `550 5.1.1` (`INVALID_RECIPIENT`) or `EAUTH` (`535`) — OR when retries reach `EMAIL_RETRY_MAX_ATTEMPTS`:
   - `deliveryAttemptService.finalizeTerminal` runs in one transaction: completes the attempt row, updates `email_messages.status` to `FAILED_TERMINAL`, appends transition, and inserts an `OPEN` row in `email_dlq_entries`.
2. Operator fixes the configuration and calls `POST /internal/dlq/:id/redrive`:
   - `dlqAdmin.service.js` (`redriveInScope`) locks `email_dlq_entries` and `email_messages` in scope (`FOR UPDATE`).
   - `assertRedriveEligible` verifies `dlqEntry.status === 'OPEN'`, `redrive_count < EMAIL_DLQ_MAX_REDRIVES`, `email.status === 'FAILED_TERMINAL'`, and rendered content (`subject` + `rendered_html`/`rendered_text`) exists (supporting both `RAW` and `TEMPLATE`).
   - Atomically marks DLQ `REDRIVEN`, resets `email_messages` to `RETRY_WAIT` (never resetting `attempt_count`), appends status transition, and inserts a new `PENDING` outbox row (`email-<id>-retry-<attempt_count + 1>`).
   - When the worker later delivers that redrive attempt, `deliveryAttemptService.success` also flips the `REDRIVEN` DLQ row to `RESOLVED`.

---

## Walkthrough 5: Redis Outage Behavior

- **During Email Acceptance (`email-api`):**
  - `tenantRateLimit.service.js` catches Redis connection/timeout errors in `redisRateLimiter.js`, logs `tenant_rate_limit.skipped_degraded`, and allows acceptance (`degraded: true`).
  - `emailAcceptance.service.js` commits cleanly to PostgreSQL and returns `202 QUEUED`.
  - `/ready` checks database/redis/queues (`src/roles/api.role.js` sets `redis`/`queues` as degraded checks on API readiness so Kubernetes/load balancers do not stop durable DB acceptance).
- **During Publishing (`email-outbox`):**
  - `queues.get(...).add(...)` throws -> `outboxPublisher.service.js` calls `handlePublishFailure`, computes exponential backoff (`computeOutboxBackoffMs`), and updates `email_outbox` (`attempt_count + 1`, `next_attempt_at`).
  - No emails are lost; once Redis recovers, `email-outbox` resumes publishing every queued row.
- **During Sending (`email-worker`):**
  - When Redis recovers and jobs run, `smtpRateLimitService.consume()` also fails open (`degraded: true`) if Redis is unreachable so rate-limiter blips never stall mail.

---

## Walkthrough 6: Cross-Organization & Cross-Tenant Isolation Check

Suppose BFF sends `X-Tenant-Id: 10`, `X-Organization-Id: 99`, requesting `GET /internal/emails/42` belonging to `(tenant_id=10, organization_id=1)`:
1. `trustedScope` freezes `req.internalContext` with `{ tenantId: "10", organizationId: "99" }`.
2. `emailQuery.service.js` (`getDetailInScope`) queries `repositories.emails.findByIdInScope(db, { id: "42", tenantId: "10", organizationId: "99" })`, executing `WHERE id = $1 AND tenant_id = $2 AND organization_id = $3`.
3. Postgres returns 0 rows -> service throws `AppError.notFound("Email not found")` (`404` instead of `403`, preventing existence enumeration across organizations or tenants).
