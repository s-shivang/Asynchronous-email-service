# Backend Learning Roadmap

This guide maps every core backend engineering concept demonstrated in this project to the exact files and functions you should read, in recommended order.

---

## Step 1: PostgreSQL Fundamentals & Transactions

- **Concepts:** Connection pooling, parameterized SQL queries (`$1`, `$2`), `BEGIN` / `COMMIT` / `ROLLBACK`, row-level locking (`SELECT ... FOR UPDATE`), `CHECK` constraints, partial indexes.
- **Read in code:**
  - `src/db/index.js` -> `createDatabase`, `query`, `withClient`, `withTransaction`, `ping`
  - `docs/schema-baseline.sql` -> all 11 tables, `FOREIGN KEY` relationships, `ck_email_templates_scope`
  - `src/db/migrations/017_simplify_portfolio_schema.sql` -> forward schema cleanup and status normalization
- **Key Takeaway:** PostgreSQL is the authoritative state store. Every critical state mutation runs inside `db.withTransaction(...)` so partial writes never survive crashes.

---

## Step 2: Multi-Tenancy, BFF Authentication & Organization Scoping

- **Concepts:** Internal microservice trust boundary, constant-time token comparison, tenant & organization data isolation, returning `404` instead of `403` on cross-tenant lookups.
- **Read in code:**
  - `src/middleware/internalAuth.middleware.js` -> `createInternalAuth`
  - `src/utils/constantTimeCompare.js` -> `constantTimeCompare`
  - `src/middleware/requireCaller.middleware.js` -> `requireCaller`
  - `src/middleware/trustedScope.middleware.js` -> `trustedScope`
  - `src/validators/internalHeaders.js` -> `parseTrustedHeaders`
  - `src/repositories/email.repository.js` -> `findByIdInScope`, `lockByIdInScope`
- **Key Takeaway:** Authentication runs *before* scope parsing (`src/app.js`), and every repository method filters SQL queries with `WHERE tenant_id = $... AND organization_id = $...`.

---

## Step 3: Idempotency & Concurrency Control

- **Concepts:** Canonical JSON serialization + SHA-256 request hashing, `Idempotency-Key`, concurrent race arbitration (`ON CONFLICT DO NOTHING` + `FOR UPDATE`), TTL expiry reuse & background cleanup.
- **Read in code:**
  - `src/services/idempotencyReservation.js` -> `reserveIdempotencyKey`
  - `src/repositories/idempotency.repository.js` -> `insertIfAbsent`, `findForUpdateInScope`, `attachEmailInScope`, `deleteExpiredBatch`
  - `src/utils/canonicalJson.js` -> canonical hashing
- **Key Takeaway:** Retrying the exact request replays `200` (`Idempotent-Replay: true`) without creating another email, while reusing a key with a different payload throws `409 IDEMPOTENCY_CONFLICT`.

---

## Step 4: Transactional Outbox Pattern

- **Concepts:** Dual-write problem (saving to Postgres vs. publishing to Redis), solving dual-writes atomically, stale-claim leasing, at-least-once publishing.
- **Read in code:**
  - `src/services/emailAcceptance.service.js` -> `createEmailAcceptanceService`, `accept`
  - `src/repositories/outbox.repository.js` -> `insertPending`, `claimPending`, `markPublished`, `recordPublishFailure`
  - `src/services/outboxPublisher.service.js` -> `createOutboxPublisherService`, `tick`, `publishOne`
- **Key Takeaway:** An outbox row is written inside the *same transaction* as `email_messages`. A separate `email-outbox` poller pushes those rows to Redis with deterministic `jobId`s so Redis downtime never loses emails.

---

## Step 5: Redis Fundamentals & Rate Limiting

- **Concepts:** Redis token bucket via atomic Lua scripting (`eval`), timeout wrapping, fail-open degradation (`degraded: true`), Layer A per-tenant admission throttle vs. Layer B global SMTP send throttle.
- **Read in code:**
  - `src/queue/connection.js` -> `createRedisConnection`
  - `src/services/redisRateLimiter.js` -> `createRateLimiter`, `consume`
  - `src/services/tenantRateLimit.service.js` -> `createTenantRateLimitService`, `enforce`
  - `src/services/smtpRateLimit.service.js` -> `createSmtpRateLimitService`, `consume`
- **Key Takeaway:** Both rate limiters run atomic Lua token buckets in Redis and intentionally **fail open** if Redis is down so PostgreSQL acceptance and SMTP sending are not blocked.

---

## Step 6: BullMQ Queues, Priority Workers & Bulk Processing

- **Concepts:** Priority queues (`email-critical`, `email-transactional`, `email-bulk`), deterministic `jobId`s (`email-<id>`, `email-<id>-retry-<attemptNo>`), chunking large bulk campaigns safely.
- **Read in code:**
  - `src/config/queues.js` -> `QUEUE_NAMES`, `PRIORITY_TO_QUEUE`, `JOB_NAMES`, `buildJobId`
  - `src/queue/queueFactory.js` & `src/queue/workerFactory.js`
  - `src/roles/worker.role.js` & `src/roles/bulkWorker.role.js`
  - `src/services/emailWorker.service.js` -> `processJob`
  - `src/services/bulkJob.service.js`, `src/services/bulkChunkDispatcher.service.js`, `src/services/bulkChunkWorker.service.js`
- **Key Takeaway:** Workers treat BullMQ payloads as pointers only and always reload authoritative state from PostgreSQL using conditional `UPDATE ... WHERE status IN ('QUEUED', 'RETRY_WAIT')`.

---

## Step 7: SMTP, Nodemailer & Template Rendering

- **Concepts:** Centralized SMTP transport, HTML variable escaping against XSS, rendering once at acceptance time (`TEMPLATE` -> frozen snapshot).
- **Read in code:**
  - `src/providers/smtp/smtp.config.js` -> `buildSmtpConfig`
  - `src/providers/smtp/smtp.transportFactory.js` -> `createSmtpTransport`, `buildTransportOptions`
  - `src/providers/smtp/smtp.adapter.js` -> `createSmtpAdapter`
  - `src/execution/smtpEmailExecutor.js` -> `createSmtpEmailExecutor`, `execute`
  - `src/templates/templateCompiler.js`, `src/templates/templateVariables.js`, `src/templates/templateRenderer.js` -> `renderTemplate`, `src/templates/templateResolver.js`
- **Key Takeaway:** Client payloads cannot override `From` (`SMTP_FROM_EMAIL`) or transport settings, and template edits/deletes never alter already-queued emails.

---

## Step 8: Retry, Backoff, Error Classification & Ambiguous Failures

- **Concepts:** Error taxonomy (`RETRYABLE`, `PERMANENT`, `POLICY`, `AMBIGUOUS`), exponential backoff + jitter, difference between `ACCEPTED` (SMTP 250) and confirmed inbox delivery.
- **Read in code:**
  - `src/providers/smtp/smtp.errorNormalizer.js` -> `normalizeSmtpError`
  - `src/retry/retryClassifier.js` -> `classify`
  - `src/retry/retrySchedule.js` -> `SCHEDULE_MS`
  - `src/retry/retryPolicy.js` -> `createRetryPolicy`
  - `src/services/deliveryAttempt.service.js` -> `success`, `retryableFailure`, `permanentFailure`, `ambiguousFailure`, `finalizeTerminal`

---

## Step 9: Dead Letter Queue (DLQ) & Crash Recovery

- **Concepts:** Atomic terminal DLQ entry creation, safe operator redrive via `PENDING` outbox row, crash recovery via `submission_started_at` marker (`DELIVERY_UNKNOWN` vs. safe retry).
- **Read in code:**
  - `src/services/dlqAdmin.service.js` -> `createDlqAdminService`, `redriveInScope`, `assertRedriveEligible`
  - `src/services/reconciliation.service.js` -> `createReconciliationService`, `tick`, `reconcileOne`, `tickBacklog`, `cleanupIdempotency`
- **Key Takeaway:** Redrive never calls `queue.add` directly — it appends a new `PENDING` row in `email_outbox`. Crash reconciliation never blind-retries an email if `submission_started_at` is already stamped.
