# Phase 2 — Persistence + Durable Send API

Status: **COMPLETE — awaiting approval before Phase 3**

Phase 2 makes PostgreSQL the authoritative record of accepted email work and exposes the internal acceptance API.
Nothing is published to Redis/BullMQ, no provider is called, no template is rendered.

```
POST /internal/emails
  requestId -> access log -> static token (401) -> trusted scope (403) -> JSON body (400/413)
  -> Idempotency-Key required (400) -> zod body validation (400) -> raw-send caller policy (422)
  -> ONE PostgreSQL transaction:
       reserve idempotency key ──┬─ existing: same hash -> replay (200 + Idempotent-Replay) / different -> 409
                                 └─ new: INSERT email_messages, email_recipients, email_status_transitions(NULL->QUEUED),
                                         email_outbox(PENDING), attach key -> COMMIT -> 202
```

## 1. Schema (migration `002_core_messages.sql`, reversible with `.down.sql`)

| Table | Purpose | Key constraints |
|---|---|---|
| `email_messages` | one logical email; tenant/org NOT NULL, `user_id` NULL, `actor_type`, `caller`, `content_mode` TEMPLATE/RAW, `template_code`/`template_data` or `subject`/`rendered_html`/`rendered_text`, `priority`, `queue_name`, `status`, `idempotency_key` NOT NULL, `request_id`, timestamps incl. `accepted_at`, `provider_submitted_at`, `cancelled_at`, soft markers | `UNIQUE (tenant_id, organization_id, idempotency_key)`; indexes `(scope, created_at DESC)`, `(scope, status)`, partial `provider_message_id`, partial retry-due |
| `email_recipients` | TO/CC/BCC rows with `email_address` (as given) + `normalized_email` | `UNIQUE (email_id, normalized_email)`, FK `ON DELETE RESTRICT`, indexes `(email_id)`, `(scope, normalized_email)`, `(scope, status)` |
| `email_delivery_attempts` | schema only (workers populate from Phase 3) | `UNIQUE (email_id, attempt_no)`, FKs RESTRICT |
| `email_outbox` | transactional outbox row per message (`queue_name`, `job_name`, `job_id = email-<id>`, `payload` = ids only) | `job_id UNIQUE`, partial index `(available_at, id) WHERE status = 'PENDING'`, FK RESTRICT |
| `email_idempotency_keys` | scoped reservation + `request_hash` + `email_id` + `response_snapshot` + `expires_at` | `UNIQUE (tenant_id, organization_id, idempotency_key)`, FK RESTRICT |
| `email_status_transitions` | append-only history (`from_status`, `to_status`, `reason`, `actor_type`, `user_id`, `request_id`) | index `(email_id, created_at)` |

All FKs are `ON DELETE RESTRICT`: a message row cannot be deleted while any recipient, attempt, outbox, idempotency or
transition row references it. No FKs to templates/providers/senders yet (their owning phases add them). Every table has
`tenant_id` + `organization_id` so scope never requires a join; `updated_at` is maintained by the 001 trigger function.

## 2. Status taxonomy (as implemented)

| Entity | Values |
|---|---|
| `email_messages.status` | `QUEUED` (initial) · `PROCESSING` · `RETRY_WAIT` · `ACCEPTED` · `DELIVERED` · `PARTIALLY_DELIVERED` · `BOUNCED` · `COMPLAINED` · `FAILED_TERMINAL` · `CANCELLED` · `SUPPRESSED` · `DELIVERY_UNKNOWN` |
| Phase 2 uses | `QUEUED`, `CANCELLED` |
| `email_recipients.status` | `PENDING` (initial) · `ACCEPTED` · `DELIVERED` · `BOUNCED` · `COMPLAINED` · `FAILED` · `SUPPRESSED` · `CANCELLED` · `UNKNOWN` |
| `email_outbox.status` | `PENDING` (initial) · `PUBLISHED` (Phase 3) · `PUBLISH_FAILED` (Phase 3) · `CANCELLED` |
| `content_mode` | `TEMPLATE` · `RAW` |
| `classification` | `STANDARD` · `TEST` (`BULK` reserved for the bulk phase) |
| `actor_type` | `USER` · `SERVICE` · `SYSTEM` · `SCHEDULED_JOB` · `WEBHOOK` |

The brief's `SUBMITTING` / `RECONCILIATION_REQUIRED` names are covered by the frozen `PROCESSING` / `DELIVERY_UNKNOWN`
(docs/architecture.md §5); `PARTIALLY_DELIVERED` was added for multi-recipient outcomes.

## 3. Request contract

Headers: `Authorization: Bearer <token>`, `X-Tenant-Id`, `X-Organization-Id`, `Idempotency-Key` (required, 1–200
printable ASCII) and optional `X-User-Id`, `X-Software-Id`, `X-Request-Id`, `X-Actor-Type`, `X-Auth-Type`.

Body (strict — unknown keys such as `tenant_id`, `organization_id`, `user_id`, `password`, `smtp`, `from` are rejected):

| Field | Rule |
|---|---|
| `template_code` | `^[a-z0-9]+(?:_[a-z0-9]+)*$`, ≤100. Selects **TEMPLATE** mode. Not resolved or rendered in Phase 2; stored for the Phase 7 renderer. |
| `event_code` | optional, `^[a-z0-9]+(?:[._-][a-z0-9]+)*$`, ≤100 |
| `recipients[]` | 1..`EMAIL_MAX_RECIPIENTS_PER_MESSAGE` (50) of `{ type: to|cc|bcc, email, name? }`; at least one `to` |
| `data` | optional plain JSON object ≤ `EMAIL_MAX_TEMPLATE_DATA_BYTES` (64 KB), depth ≤ 16, keys `__proto__`/`constructor`/`prototype` forbidden at any depth |
| `priority` | `critical` \| `transactional` (default). `bulk` is rejected: bulk work uses the bulk API |
| `classification` | `STANDARD` (default) \| `TEST` |
| `subject`, `html`/`text` | **RAW** mode (mutually exclusive with `template_code`); `subject` ≤ 998, bodies ≤ `EMAIL_MAX_RAW_BODY_BYTES` (512 KB), `<script>` rejected. Only callers listed in `EMAIL_RAW_SEND_CALLERS` (default `bff`) may use it → otherwise 422 `UNPROCESSABLE` before any DB access |
| `reply_to` | optional email, normalized |
| `sender_identity_id`, `provider_config_id` | optional BIGINT strings, stored opaque; existence/ownership validated when those tables exist (Phase 4) |
| `metadata` | optional JSON object ≤ 4 KB; stored, **not** part of the idempotency hash |

Actor attribution: `X-Actor-Type` when supplied by the authenticated caller, else `USER` if `X-User-Id` present, else
`SERVICE`. `caller` (from the token) is stored independently, so attribution can never widen authorization.

## 4. Recipient normalization and deduplication

1. Trim; reject empty, non-ASCII, >254 chars, bad local part/domain/TLD.
2. `normalized_email` = whole address lower-cased (local part too — documented decision: providers treat it
   case-insensitively and one canonical form makes dedupe/suppression reliable). `email_address` keeps the given form.
3. One recipient row per normalized address per message. Across types the highest precedence wins: **TO > CC > BCC**;
   within a type the first occurrence wins and its display name is kept (a later name fills in only if the winner had none).
4. Dropped duplicates are counted in `email_messages.metadata.duplicate_recipients_dropped`.
5. `UNIQUE (email_id, normalized_email)` in the schema is the final guard.

## 5. Idempotency

Scope: `(tenant_id, organization_id, idempotency_key)` — the same key is independent in another tenant or organization.

Canonical hash: SHA-256 of canonical JSON (keys sorted recursively, arrays in order) of the **logical definition**:
`content_mode, event_code, template_code, subject, html, text, data, priority, classification, reply_to (normalized),
sender_identity_id, provider_config_id, recipients[{type, email(normalized)} sorted by email]`.
Excluded on purpose: request id, headers, user/software/actor, `metadata`, timestamps, recipient display names,
original address casing, key order and whitespace.

Concurrency: the transaction starts with `INSERT INTO email_idempotency_keys … ON CONFLICT DO NOTHING RETURNING`.
PostgreSQL blocks a second inserter on the unique index until the first transaction commits or aborts; the loser gets no
row, reads the committed reservation and either replays (`200`, `Idempotent-Replay: true`, same `email_id`/current status)
or gets `409 IDEMPOTENCY_CONFLICT`. No process-local locks. A reservation is attached to its `email_id` inside the same
transaction, so an unattached committed reservation cannot exist; if the winner aborted, the loser's insert proceeds.
Keys carry `expires_at = now() + EMAIL_IDEMPOTENCY_TTL_DAYS` for the Phase 13 retention job.

## 6. Transaction boundary

`db.withTransaction(client => …)` with **one** client for every statement: reservation → message → recipients →
transition → outbox → attach. Any failure rolls back everything (tests inject failures at each step). There can never be
a message without recipients/outbox, an outbox row without a message, or a reservation pointing at a missing message.
Redis is not referenced anywhere on this path.

## 7. Queue selection & outbox row

`priority` → `queue_name` via `config/queues.js`: `critical → email-critical`, `transactional → email-transactional`.
Outbox row: `job_name = send-email`, `job_id = email-<email_id>`, `payload = { email_id, tenant_id, organization_id }`
(ids only — workers load content from PostgreSQL), `status = PENDING`, `available_at = now()`.

## 8. Cancellation

`POST /internal/emails/:id/cancel` (optional `{ "reason": "…" }`): one transaction —
`SELECT … FOR UPDATE` in scope → already `CANCELLED` ⇒ `200` with `already_cancelled: true` and **no new transition**;
status ∉ {`QUEUED`, `RETRY_WAIT`} ⇒ `409 CONFLICT` (provider-submitted or terminal work is never recalled);
else message → `CANCELLED` (+`cancelled_at`), recipients `PENDING → CANCELLED`, outbox `PENDING → CANCELLED`
(+`cancelled_at`, row kept), transition `QUEUED → CANCELLED` appended with actor/user/request id. Another tenant/org
gets `404`. Nothing is deleted.

## 9. Phase 3 publisher contract (frozen here)

```sql
-- claim
SELECT id, email_id, queue_name, job_name, job_id, payload
FROM email_outbox
WHERE status = 'PENDING' AND available_at <= now()
ORDER BY available_at, id
LIMIT $batch
FOR UPDATE SKIP LOCKED;
-- publish: Queue.add(job_name, payload, { jobId: job_id })
-- mark (predicate guarantees a concurrent cancel wins)
UPDATE email_outbox SET status = 'PUBLISHED', published_at = now(), attempt_count = attempt_count + 1
WHERE id = $1 AND status = 'PENDING';
```
Workers must re-read `email_messages.status` before any provider call and skip `CANCELLED`. Cancel and claim are both
row-locked; whichever commits first determines the outcome, and a job that was already published for a now-cancelled
message is a no-op at the worker.

## 10. Redis independence

`POST /internal/emails` never touches Redis. Verified two ways: an `email-api` booted against a dead Redis URL still
answers `202` and persists message/recipients/`PENDING` outbox while `/ready` is `503 { redis:false, queues:false }`
(integration test), and manually with `docker compose stop redis` (see §12).

## 11. Error codes used

`VALIDATION_ERROR` 400 · `UNAUTHENTICATED` 401 · `INVALID_INTERNAL_CONTEXT` 403 · `NOT_FOUND` 404 (also for another
tenant's id and malformed ids) · `CONFLICT` 409 (cancel after submission, reservation race) · `IDEMPOTENCY_CONFLICT` 409 ·
`UNPROCESSABLE` 422 (raw send not permitted) · `PAYLOAD_TOO_LARGE` 413 · `INTERNAL_ERROR` 500.

## 12. Manual verification

```bash
cd Desktop/service/asynchronous-email-service
docker compose up -d && npm run migrate && npm run migrate:status
PROCESS_ROLE=email-api npm start &
TOKEN=$(grep '^INTERNAL_SERVICE_TOKEN=' .env | cut -d= -f2)

curl -i -X POST http://127.0.0.1:9120/internal/emails \
  -H "Authorization: Bearer $TOKEN" -H "X-Tenant-Id: 12" -H "X-Organization-Id: 45" \
  -H "Idempotency-Key: payment-received:PAY-88019" -H "Content-Type: application/json" \
  -d '{"event_code":"payment.received","template_code":"payment_received",
       "recipients":[{"type":"to","email":"customer@example.com"}],
       "data":{"customer_name":"Rahul","amount":12500,"invoice_number":"INV-1022"},
       "priority":"transactional"}'
# -> 202 {"success":true,"data":{"email_id":"1","status":"QUEUED"}}   (repeat: 200 + Idempotent-Replay: true)

curl -s http://127.0.0.1:9120/internal/emails/1 -H "Authorization: Bearer $TOKEN" -H "X-Tenant-Id: 12" -H "X-Organization-Id: 45"
curl -s -X POST http://127.0.0.1:9120/internal/emails/1/cancel -H "Authorization: Bearer $TOKEN" -H "X-Tenant-Id: 12" -H "X-Organization-Id: 45"

# Redis outage
docker compose stop redis; curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:9120/ready   # 503
curl ... POST /internal/emails with a new Idempotency-Key                                            # still 202
docker compose start redis
```

PostgreSQL checks:
```bash
docker exec aes-postgres psql -U triostack -d triostack_email -c "SELECT id, tenant_id, organization_id, user_id, actor_type, status, priority, queue_name, content_mode, idempotency_key FROM email_messages ORDER BY id DESC LIMIT 5;"
docker exec aes-postgres psql -U triostack -d triostack_email -c "SELECT email_id, recipient_type, normalized_email, status FROM email_recipients ORDER BY id DESC LIMIT 5;"
docker exec aes-postgres psql -U triostack -d triostack_email -c "SELECT email_id, from_status, to_status, reason, actor_type, user_id FROM email_status_transitions ORDER BY id DESC LIMIT 5;"
docker exec aes-postgres psql -U triostack -d triostack_email -c "SELECT email_id, queue_name, job_id, status, available_at, published_at, cancelled_at FROM email_outbox ORDER BY id DESC LIMIT 5;"
docker exec aes-postgres psql -U triostack -d triostack_email -c "SELECT tenant_id, organization_id, idempotency_key, left(request_hash,12) hash, email_id FROM email_idempotency_keys ORDER BY id DESC LIMIT 5;"
docker exec aes-redis redis-cli --scan --pattern 'triostack:email:*'      # only *:meta keys, no jobs
```

## 13. Tests

`npm test` (unit, 80): validator/normalization/hash (`emailRequest.test.js`), HTTP contract with a DB that must not be
reached (`sendApi.test.js`), plus all Phase 1 suites.
`INTEGRATION_TESTS=1 … npm run test:integration` (12): acceptance rows, critical/raw path, nullable user + actor,
scoped GET, replay, conflict, per-tenant/org independence, 12-way concurrency, rollback injection at four steps + FK
integrity, dead-Redis acceptance, cancellation (scoped, idempotent, audit preserved, publisher predicate), refusal after
submission, migration 002 down/up.

## 14. Known limitations → later phases

- `sender_identity_id` / `provider_config_id` are stored unverified (Phase 4 adds FKs + ownership checks).
- TEMPLATE-mode messages have `subject = NULL` until rendered (Phase 7); GET exposes no body/data by design.
- No listing endpoint yet (`GET /api/email/messages` is Phase 6). No retention job for expired idempotency keys (Phase 13).

## 15. Phase 3 handoff

Phase 3 implements the publisher contract in §9 inside `roles/outbox.role.js` (replacing the no-op tick), the three
workers via `queue/workerFactory.js`, the retry classifier writing `email_delivery_attempts` and `RETRY_WAIT`/
`FAILED_TERMINAL` transitions, and `email_dlq_entries` (migration 003). It must keep the invariants above:
`PENDING`-predicated publish, status re-check in the worker, append-only transitions, ids as strings.
