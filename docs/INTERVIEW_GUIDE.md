# Interview Preparation Guide (Fresher Backend Role)

This guide covers architecture explanations grounded in the exact implementation and **32 realistic backend interview questions & answers**.

---

## Part 1: System Overview in Simple Language

1. **What problem does this project solve?** Sending emails inside an HTTP API call is slow and unreliable because SMTP servers can lag or fail temporarily. This service accepts requests immediately into PostgreSQL and sends them reliably in the background with retries, rate limiting, and audit logs.
2. **Why this architecture?** Decoupling **acceptance** (`email-api` + PostgreSQL) from **publishing** (`email-outbox`) and **delivery** (`email-worker` + Redis/BullMQ + Nodemailer) guarantees emails are never lost if Redis or SMTP goes down.
3. **Why PostgreSQL?** PostgreSQL gives ACID transactions, row locking (`FOR UPDATE`), foreign keys, and unique constraints so `email_messages`, `email_idempotency_keys`, and `email_outbox` stay consistent.
4. **Why Redis?** Redis is fast in-memory storage used for BullMQ background job queues and atomic Lua token-bucket rate limiting (`src/services/redisRateLimiter.js`).
5. **Why BullMQ?** BullMQ handles delayed jobs, priority queues (`email-critical`, `email-transactional`, `email-bulk`), concurrency control, and graceful worker shutdown out of the box.
6. **What happens if Redis crashes?** Accepted emails remain safely stored as `PENDING` rows in PostgreSQL `email_outbox`. `email-api` rate limiting fails open (`tenantRateLimit.service.js`), and `email-outbox` waits with exponential backoff until Redis comes back.
7. **What happens if SMTP is down?** Nodemailer errors (`ECONNREFUSED`, `ETIMEDOUT`) are normalized (`smtp.errorNormalizer.js`), classified as `RETRYABLE` (`retryClassifier.js`), and automatically rescheduled (`30s -> 2m -> 10m -> 30m -> 2h` + jitter).
8. **How is the service scaled?** Horizontally add stateless `email-api` instances behind a load balancer and run multiple `email-worker` processes while sharing one global Redis SMTP rate limit (`smtpRateLimit.service.js`).
9. **What are its known limitations?** No confirmed inbox delivery or bounce webhooks (SMTP `250 OK` sets `ACCEPTED`), no binary attachments, single centralized `SMTP_FROM_EMAIL`, and network drops mid-DATA produce `DELIVERY_UNKNOWN` instead of automatic duplicates.

---

## Part 2: 32 Backend Interview Questions & Answers

### Architecture & Async Processing

**Q1. Why not call Nodemailer directly inside the `POST /internal/emails` controller?**  
**A:** SMTP handshakes take hundreds of milliseconds or time out completely. Calling Nodemailer synchronously would block Express request threads, tie API availability to SMTP uptime, and lose emails on transient network errors. Instead, `emailAcceptance.service.js` (`accept`) commits the request to PostgreSQL in milliseconds and returns `202 QUEUED`, letting `email-worker` handle SMTP asynchronously.

**Q2. Explain how a single request flows from the BFF to Mailpit/SMTP.**  
**A:** The BFF calls `POST /internal/emails` (`internalEmail.routes.js`). Middleware validates the bearer token (`createInternalAuth`), headers (`trustedScope`), and payload (`buildSendEmailSchema`). `emailAcceptance.service.js` writes `email_messages`, `email_recipients`, `email_status_transitions`, `email_idempotency_keys`, and `email_outbox` (`PENDING`) in one Postgres transaction. `email-outbox` (`outboxPublisher.service.js`) polls `email_outbox` and calls `queue.add(...)` into BullMQ. `email-worker` (`emailWorker.service.js`) claims the row in Postgres, `smtpEmailExecutor.js` checks `smtpRateLimit.service.js`, marks `submission_started_at`, sends via `smtp.adapter.js`, and `deliveryAttempt.service.js` records `ACCEPTED`.

**Q3. Why split this service into 5 separate `PROCESS_ROLE` processes instead of one monolith?**  
**A:** Separating `email-api`, `email-outbox`, `email-worker`, `email-bulk-worker`, and `email-reconciliation` (`src/roles/index.js`) lets each workload scale and restart independently. Heavy bulk chunking never starves HTTP API latency, and an SMTP worker crash never brings down `email-api`.

**Q4. Why are there three email queues (`email-critical`, `email-transactional`, `email-bulk`)?**  
**A:** Defined in `src/config/queues.js` (`PRIORITY_TO_QUEUE`), separating queues prevents a 10,000-recipient marketing bulk campaign (`email-bulk`) from delaying password resets (`email-critical`) or order receipts (`email-transactional`).

**Q5. How do you ensure graceful shutdown during deployments?**  
**A:** `src/utils/gracefulShutdown.js` runs registered shutdown hooks in LIFO/ordered stages across roles (stop accepting new HTTP requests or BullMQ jobs, wait for active jobs, close SMTP transport, close Redis/queues, then close the PostgreSQL pool).

---

### PostgreSQL, Transactions & Transactional Outbox

**Q6. What is the dual-write problem, and how does this project solve it?**  
**A:** If `emailAcceptance.service.js` wrote to PostgreSQL and then called Redis `queue.add()`, a crash or Redis error in between would save the email in PostgreSQL without ever queueing it (or vice versa). We solve this with the **Transactional Outbox Pattern**: `emailAcceptance.service.js` inserts both `email_messages` and `email_outbox` (`PENDING`) inside one `db.withTransaction(...)` block so either both commit or both roll back.

**Q7. Why treat PostgreSQL as authoritative and BullMQ payloads as mere pointers?**  
**A:** A BullMQ job only carries `{ emailId, tenantId, organizationId, queueName, outboxId }` (`src/validators/emailJobPayload.js`). When `emailWorker.service.js` picks up a job, it executes `claimForProcessingInScope` in PostgreSQL (`UPDATE email_messages ... WHERE status IN ('QUEUED', 'RETRY_WAIT')`). If the email was already cancelled or processed by a duplicate delivery, Postgres returns 0 rows and the worker safely skips sending.

**Q8. What happens if two `email-outbox` instances poll at the same time?**  
**A:** `repositories.outbox.claimPending` claims rows atomically with `claimed_by` and `claimed_at`. If one publisher crashes mid-publish, another instance reclaims the row once `EMAIL_OUTBOX_CLAIM_STALE_MS` expires, and pushes it using the same deterministic `job_id` (`email-<id>`). BullMQ ignores duplicate active/waiting job IDs.

**Q9. What does `email_status_transitions` store, and why have it alongside `email_messages.status`?**  
**A:** `email_messages.status` tracks the *current* state for fast queries and locking, while `email_status_transitions` (`statusTransition.repository.js`) is an append-only audit log recording `from_status`, `to_status`, `reason`, `attempt_no`, and timestamps for debugging and customer support.

**Q10. Why run `017_simplify_portfolio_schema.sql` as a forward migration instead of editing `001`–`016`?**  
**A:** Editing already-applied migrations causes checksum drift (`migrate.js` detects drift) on existing databases. Keeping `001`–`016` immutable and adding `017_simplify_portfolio_schema.sql` updates existing dev schemas cleanly while `docs/schema-baseline.sql` gives fresh installations a single clean SQL file.

---

### Multi-Tenancy, Security & BFF Authentication

**Q11. How does multi-tenancy and organization isolation work in SQL queries?**  
**A:** Every tenant-owned table has `NOT NULL` `tenant_id` and `organization_id` columns. Repository methods such as `emails.findByIdInScope` include `WHERE id = $1 AND tenant_id = $2 AND organization_id = $3`. No global `findById` exists on external admin/API routes.

**Q12. Why return `404 Not Found` instead of `403 Forbidden` when another tenant requests an email ID?**  
**A:** Returning `403` confirms that `email_id = 42` exists under another tenant (existence enumeration). Returning `404` (`AppError.notFound`) keeps tenants blind to each other's IDs.

**Q13. Why shouldn't this service accept `tenant_id` or `organization_id` from a browser JSON body?**  
**A:** A malicious client can spoof JSON bodies. Only the trusted BFF passes `X-Tenant-Id` and `X-Organization-Id` derived from the user's verified session (`trustedScope.middleware.js`), authenticated with `INTERNAL_SERVICE_TOKEN` (`createInternalAuth`).

**Q14. Why use `constantTimeCompare` to verify `INTERNAL_SERVICE_TOKEN`?**  
**A:** Standard `===` string comparison stops at the first mismatching character, leaking secret bytes over microsecond timing differences. `src/utils/constantTimeCompare.js` uses `crypto.timingSafeEqual` after length hashing/padding so comparisons run in constant time.

**Q15. How do you prevent clients from spoofing the email `From` address or leaking credentials?**  
**A:** `buildSendEmailSchema` uses strict Zod objects that reject removed fields like `sender_identity_id` and `provider_config_id` (`400 VALIDATION_ERROR`). `smtp.adapter.js` always builds `from` from server environment variables `SMTP_FROM_EMAIL` and `SMTP_FROM_NAME`, and `src/logging/redaction.js` strips secrets and template PII from logs.

---

### Idempotency

**Q16. How does idempotency work in `emailAcceptance.service.js`?**  
**A:** Before running business logic, `buildLogicalDefinition` + `hashCanonical` (`src/utils/canonicalJson.js`) creates a deterministic SHA-256 hash of the normalized request. Inside the DB transaction, `reserveIdempotencyKey` (`src/services/idempotencyReservation.js`) reserves `(tenant_id, organization_id, idempotency_key)` and compares `request_hash`: matching hash returns HTTP `200` with `Idempotent-Replay: true`; different hash returns HTTP `409 IDEMPOTENCY_CONFLICT`.

**Q17. How do you handle a race condition when 10 identical requests arrive at the exact same millisecond?**  
**A:** `idempotency.repository.js` (`insertIfAbsent`) attempts `INSERT ... ON CONFLICT DO NOTHING RETURNING *`. Only one transaction inserts the reservation row; the other 9 hit `null` and execute `findForUpdateInScope` (`SELECT ... FOR UPDATE`), which blocks until the first transaction commits and attaches `email_id`, after which all 9 cleanly replay the same `email_id`.

**Q18. What happens when an idempotency key expires (`EMAIL_IDEMPOTENCY_TTL_DAYS`), and how are old keys cleaned?**  
**A:** `reserveIdempotencyKey` checks `existing.expires_at <= new Date()`. If expired, it deletes the stale reservation row (preserving `email_messages` because `ON DELETE RESTRICT` blocks cascading deletion) and creates a new email (`202`). Periodically, `reconciliation.service.js` (`cleanupIdempotency`) deletes expired keys in bounded batches (`deleteExpiredBatch`).

---

### Retries, Backoff, Rate Limiting & DLQ

**Q19. How are SMTP errors classified between retryable, permanent, policy, and ambiguous?**  
**A:** `smtp.errorNormalizer.js` maps Nodemailer network/SMTP codes (`ETIMEDOUT`, `EAUTH`/535, `550`, `421`), and `retryClassifier.js` (`classify`) classifies in precedence order: `AMBIGUOUS` (mid-DATA socket drop) -> `POLICY` (`INVALID_TENANT_SCOPE`, `UNAUTHORIZED_RAW_SEND`) -> `PERMANENT` (`INVALID_RECIPIENT`, `SMTP_AUTH_FAILED`, `5xx`) -> `RETRYABLE` (`ETIMEDOUT`, `ECONNREFUSED`, `4xx`, `SMTP_RATE_LIMITED`).

**Q20. Why add random jitter (`EMAIL_RETRY_JITTER_MS`) to exponential backoff?**  
**A:** Without jitter, if an SMTP server drops 500 concurrent requests at 12:00:00, all 500 would retry at the exact same second (thundering herd). `createRetryPolicy` (`src/retry/retryPolicy.js`) adds uniform random jitter `[0, EMAIL_RETRY_JITTER_MS]` to `SCHEDULE_MS` so retries spread smoothly over time.

**Q21. Why does each retry get a new `email_outbox` row with `email-<id>-retry-<attemptNo>`?**  
**A:** BullMQ ignores `queue.add()` if a completed or existing job with the same `jobId` is still in Redis. Using `buildJobId.emailRetry(emailId, nextAttemptNo)` gives each retry attempt a unique deterministic BullMQ job ID while keeping publishing idempotent for that specific attempt.

**Q22. How does the global SMTP rate limit (`smtpRateLimit.service.js`) work across multiple workers and priority queues?**  
**A:** It uses a single shared Redis key (`${REDIS_KEY_PREFIX}:smtp:global:minute`) updated atomically by a Lua token bucket script in `redisRateLimiter.js`. Checked in `smtpEmailExecutor.js` *before* `markSubmissionStartedInScope`, an exceeded bucket returns `RETRYABLE_FAILURE` (`SMTP_RATE_LIMITED`) without counting as an SMTP attempt submission.

**Q23. Why do both Redis rate limiters "fail open" (`degraded: true`) when Redis is down?**  
**A:** Rate limiting is defense-in-depth, not a database correctness rule. Failing open ensures a transient Redis hiccup does not take down `email-api` acceptance or stop healthy workers from delivering transactional emails.

**Q24. Explain how DLQ redrive works and why it never calls `queue.add` directly.**  
**A:** Calling `queue.add` inside an HTTP request risks leaving Redis queued while the database transaction rolls back (another dual-write bug). Instead, `dlqAdmin.service.js` (`redriveInScope`) atomically marks `email_dlq_entries` as `REDRIVEN`, moves `email_messages` back to `RETRY_WAIT`, and inserts a `PENDING` `email_outbox` row. `email-outbox` then handles queueing reliably.

**Q25. How can `TEMPLATE`-mode emails be safely redriven in DLQ without breaking if the template changed?**  
**A:** At acceptance time (`emailAcceptance.service.js`), templates are resolved and rendered immediately, freezing `subject`, `rendered_html`, and `rendered_text` onto `email_messages`. Both `smtpEmailExecutor.js` and `dlqAdmin.service.js` read those frozen snapshot columns rather than re-querying `email_templates`.

---

### Crash Recovery & Ambiguous Delivery

**Q26. How does crash reconciliation avoid duplicate emails if `email-worker` crashes mid-send?**  
**A:** Immediately before calling Nodemailer (`smtpAdapter.send`), `smtpEmailExecutor.js` executes `repositories.emails.markSubmissionStartedInScope` to set `submission_started_at = now()`. When `reconciliation.service.js` (`tick` -> `reconcileOne`) finds a stale `PROCESSING` row:
- If `submission_started_at` is `NULL` (Case A: crashed before calling SMTP), it safely schedules a `RETRYABLE_FAILURE`.
- If `submission_started_at` is set (Case B: crashed after SMTP handoff may have started), it marks the message `DELIVERY_UNKNOWN` and never auto-resends.

**Q27. Why does SMTP `250 OK` set status `ACCEPTED` instead of `DELIVERED`?**  
**A:** SMTP `250 OK` only means the receiving relay server took custody of the message; the message could still bounce downstream later. Since webhooks were intentionally removed in this simplified architecture, labeling SMTP acceptance as `ACCEPTED` stays honest and accurate.

**Q28. What happens if `email_outbox` fails to publish to Redis 20 times in a row?**  
**A:** After `EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS` (default 20), `outbox.repository.js` (`recordPublishFailure`) marks the outbox row `PUBLISH_FAILED` so it doesn't spin endlessly, while keeping the `email_messages` row intact. Operators can inspect `/internal/outbox?status=PUBLISH_FAILED` and trigger `POST /internal/outbox/:id/retry` once Redis is healthy.

---

### Templates, XSS Protection & Bulk Emails

**Q29. How does this service prevent XSS or code injection inside email templates?**  
**A:** `templateCompiler.js` replaces `{{path}}` placeholders using literal string lookup with HTML escaping enabled by default (`{ escape: true }` in `templateRenderer.js` for `html_template`) — no `eval` or `Function` execution is used. Plus, `rawHtmlSafety.js` validates raw HTML limits cleanly.

**Q30. How do you safely delete a template when bulk jobs or sent emails exist?**  
**A:** `template.service.js` (`remove`) checks `repositories.bulkJobs.countActiveByTemplateInScope` first and blocks deletion with `409 CONFLICT` if a `DRAFT`, `QUEUED`, `PROCESSING`, or `PAUSED` bulk job still needs it. Historical `email_messages` have `ON DELETE SET NULL` on `template_id` and already hold their rendered snapshot.

**Q31. How do bulk email jobs stay fast without overloading Redis or memory?**  
**A:** Uploading recipients stores rows in `email_bulk_recipients` (Postgres). On `finalize`, `bulkJob.service.js` slices them into `email_bulk_chunks` (default size 250). Only small chunk pointers (`{ chunkId, bulkJobId }`) go into Redis via `bulkChunkDispatcher.service.js`, and `bulkChunkWorker.service.js` processes recipients per chunk through `emailAcceptance.service.js`, isolating per-recipient validation failures.

**Q32. Why does the database use `BIGINT` IDs returned as strings in JSON?**  
**A:** JavaScript's `Number.MAX_SAFE_INTEGER` is `2^53 - 1`, whereas PostgreSQL `BIGSERIAL` supports signed 64-bit integers (`2^63 - 1`). Returning IDs as strings prevents silent precision corruption for large IDs in JSON responses (`emailRequest.js` validates them as digit strings).
