# Phase 3 — Queue Reliability, Outbox Publisher, Workers, Retry, DLQ

Status: **COMPLETE — awaiting approval before Phase 4**

Phase 3 turns the durable PostgreSQL acceptance layer from Phase 2 into a reliable asynchronous execution pipeline.
There is still **no real SMTP/provider integration** — the worker engine is fully built and tested against a
deterministic in-process executor, but the *production* `email-worker` role wires no executor at all, so a real
customer email is never faked into a send.

```
PostgreSQL email_outbox (PENDING)
        │  claim (SKIP LOCKED, single UPDATE statement)
        ▼
Outbox Publisher  ──Queue.add(jobId=deterministic)──▶  BullMQ (email-critical / email-transactional)
        │  mark PUBLISHED (WHERE status='PENDING')
        ▼
Email Worker  ──claim (email_messages: QUEUED/RETRY_WAIT → PROCESSING, atomic)──▶  PostgreSQL
        │  fetch email + recipients, resolve executor
        │  production: no executor registered → "worker.execution_disabled", email left untouched
        │  tests: injected phase3TestExecutor → SUCCESS | RETRYABLE_FAILURE | PERMANENT_FAILURE | AMBIGUOUS
        ▼
Delivery Attempt Service (one transaction per outcome)
        ├─ SUCCESS            → ACCEPTED, recipients ACCEPTED
        ├─ RETRYABLE_FAILURE  → RETRY_WAIT + new outbox row at next_retry_at   (until EMAIL_RETRY_MAX_ATTEMPTS)
        ├─ RETRYABLE_FAILURE  → FAILED_TERMINAL + DLQ                          (budget exhausted)
        ├─ PERMANENT_FAILURE  → FAILED_TERMINAL + DLQ                          (atomic, same transaction)
        └─ AMBIGUOUS          → DELIVERY_UNKNOWN, no retry, no DLQ
```

## 1. Outbox publisher algorithm

**Claim** (`outbox.repository.claimPending`) — one statement, no explicit transaction needed:

```sql
UPDATE email_outbox
SET claimed_by = $2, claimed_at = now()
WHERE id IN (
    SELECT id FROM email_outbox
    WHERE status = 'PENDING'
      AND available_at <= now()
      AND (claimed_at IS NULL OR claimed_at < now() - ($3 || ' milliseconds')::interval)
    ORDER BY available_at, id
    LIMIT $1
    FOR UPDATE SKIP LOCKED
)
RETURNING id, email_id, tenant_id, organization_id, queue_name, job_name, job_id, attempt_count;
```

Concurrent publisher processes calling this at the same instant get **disjoint rows**: `SKIP LOCKED` means a row
already locked by another in-flight claim is simply skipped, not blocked on. The `claimed_at` staleness filter
(`EMAIL_OUTBOX_CLAIM_STALE_MS`, default 60s) additionally protects the *sequential* case — a publisher that claimed a
row and then crashed before publishing leaves `claimed_by`/`claimed_at` set but `status` still `PENDING`; another
publisher (or the same one, next tick) will not re-claim it until the stale window passes, and will once it does.

**Publish**, per claimed row, outside any DB transaction (so no lock is held across the Redis call):

```
try { await queue.add(job_name, minimalPayload, { jobId: job_id }) }
catch (error) { recordPublishFailure(...) ; continue }   // Queue.add threw

try { const marked = await markPublished(row) }           // WHERE status='PENDING'
catch (error) { recordPublishFailure(...) }                // DB blip right after a successful add
if (!marked) log "publish_skipped_cancelled"                // cancelled between claim and here — not an error
```

`markPublished`:
```sql
UPDATE email_outbox
SET status='PUBLISHED', published_at=now(), attempt_count=attempt_count+1, claimed_by=NULL, claimed_at=NULL
WHERE id=$1 AND tenant_id=$2 AND organization_id=$3 AND status='PENDING'
```
The `status='PENDING'` predicate is the cancellation-race guard (§4 below).

`recordPublishFailure` releases the claim, bumps `attempt_count`, sets `last_error`, and reschedules `available_at`
with a bounded exponential backoff (`EMAIL_OUTBOX_PUBLISH_RETRY_BASE_MS`/`_MAX_MS`, independent of the business retry
schedule in `src/retry/` — this backoff governs *publish* attempts, not delivery attempts). Past
`EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS` (default 20) the row becomes `PUBLISH_FAILED` — operator-visible, but the
**message itself is never touched**; it stays `QUEUED`/`RETRY_WAIT` in PostgreSQL, nothing is lost.

## 2. Delivery guarantee

**AT-LEAST-ONCE** execution infrastructure, made safe by two independent layers:

1. **Deterministic, never-reused BullMQ job ids** (`config/queues.js`'s `buildJobId`) mean a redundant `Queue.add()`
   for the same outbox row is a no-op in BullMQ's own terms (it ignores `add()` for an id still
   waiting/active/delayed).
2. **PostgreSQL state guard** (`email_messages.status` claim, §5) means even a job that *is* genuinely redelivered by
   BullMQ (worker crash, network blip) executes the provider call **at most once** — the second delivery finds the
   message already claimed/advanced and skips.

Layer 2 is the one that actually matters for correctness; layer 1 is what keeps duplicate-job *creation* rare and
Redis tidy. PostgreSQL remains authoritative throughout — this is proven directly: `POST /internal/emails` never
touches Redis (Phase 2, unchanged), and a running `email-api` answers `202` and durably persists work while
`docker compose stop redis` is in effect (§9 manual verification).

## 3. BullMQ job id scheme

Hyphen-delimited, **not colon-delimited**. `email-<id>` for the first attempt, `email-<id>-retry-<attemptNo>` for
each retry cycle (never reused — attempt numbers only increase). BullMQ's `Job` constructor throws
`"Custom Id cannot contain :"` for any custom id containing exactly one `:` (the exemption is reserved for its own
3-segment repeatable-job ids). The original Phase 1/2 draft used colons and was never exercised against real BullMQ
until this phase actually called `Queue.add()` — corrected here, see `docs/architecture.md §7` for the frozen table.

## 4. Cancellation race protection

```
publisher claims row (still PENDING)
        │
        ▼                              ┌─ user cancels: email_outbox PENDING → CANCELLED
   Queue.add() succeeds  ◀──────────── race ─┤
        │                              └─ (may happen before OR after Queue.add — doesn't matter)
        ▼
   markPublished() WHERE status='PENDING'
        │
        ├─ 0 rows (already CANCELLED) → log "publish_skipped_cancelled", not an error
        └─ 1 row → PUBLISHED
```

Either way, a job may already be sitting in Redis for a now-cancelled email. **This is fine and expected**: the
worker independently re-fetches `email_messages` and claims with `status IN ('QUEUED','RETRY_WAIT')` — a cancelled
message is neither, so the claim fails, the worker logs `worker.skipped_cancelled`, and no provider call, no delivery
attempt row representing a submission, and no DLQ entry are ever created. Proven end-to-end in
`tests/integration/emailWorker.test.js`'s cancellation-race test (publish → cancel → run worker → zero executor calls).

## 5. Worker architecture

One shared processor (`emailWorker.service.js`) is registered for `email-critical` and `email-transactional`
(`email-bulk` is verified to exist but has no consumer — nothing produces jobs on it yet; bulk lifecycle is a later
phase). Per job:

1. Validate the payload shape (`validators/emailJobPayload.js`) — malformed payload throws, BullMQ marks the job
   failed, nothing in PostgreSQL is touched (there's no valid `emailId` to act on).
2. Resolve an executor for `{ queueName, tenantId, organizationId }`. **Production default: `() => null`** — see §8.
   If no executor, log `worker.execution_disabled` and return; **the email is not claimed at all**.
3. One transaction: `claimForProcessingInScope` (`UPDATE ... WHERE status IN ('QUEUED','RETRY_WAIT') SET
   status='PROCESSING', attempt_count=attempt_count+1 RETURNING *`), `insertStarted` (delivery attempt row,
   `attempt_no` = the just-returned `attempt_count`), `statusTransitions.append`. All local DB writes, no network
   call in between, to keep the "claimed but nothing else recorded" crash window as small as possible.
4. If the claim returned no row, another delivery already won it (or the message is final/cancelled/ambiguous/not
   found) — log a precise skip reason and return; **no new transition, no re-send**.
5. Fetch recipients, call `executor.execute({ email, recipients, attempt })`.
6. Dispatch the outcome to `deliveryAttempt.service.js` (§6). An executor that **throws** (rather than returning a
   classified outcome) is treated as `AMBIGUOUS`, never `RETRYABLE` — its underlying call may have already reached a
   real provider, and re-sending would risk a duplicate real email.

### Worker state guards (spec §44)

| Email status at claim time | Outcome |
|---|---|
| `QUEUED` | claimable, `attempt_no = 1`, `from_status` inferred `QUEUED` |
| `RETRY_WAIT` | claimable, `attempt_no > 1`, `from_status` inferred `RETRY_WAIT` (deterministic: only a prior retryable failure produces `attempt_count > 0` before a claim) |
| `CANCELLED` | skip, `worker.skipped_cancelled` |
| `FAILED_TERMINAL` | skip, `worker.skipped_terminal` |
| `DELIVERY_UNKNOWN` | skip, `worker.skipped` reason `ambiguous_already` — never auto-resent |
| `PROCESSING` (another delivery won the race) | skip, `worker.skipped` reason `in_progress` |
| `ACCEPTED` / `DELIVERED` / `PARTIALLY_DELIVERED` / `BOUNCED` / `COMPLAINED` / `SUPPRESSED` | skip, `worker.skipped` reason `final` |
| not found in scope | skip, `worker.skipped` reason `not_found` (defensive; should not happen) |

Two duplicate-execution scenarios are proven in `tests/integration/emailWorker.test.js`: (a) manually replaying the
same completed BullMQ job's data a second time, and (b) a genuine worker crash mid-completion (below).

## 6. Delivery attempt lifecycle

`deliveryAttempt.service.js` — one PostgreSQL transaction per outcome, always completing the attempt row with the
**outcome that actually happened** (never silently reclassified) before touching `email_messages`:

| Outcome | Attempt `result`/`error_class`/`retryable` | `email_messages` | Extra |
|---|---|---|---|
| SUCCESS | `SUCCESS` / – / false | `ACCEPTED`, `provider_submitted_at`/`provider_accepted_at`/`provider_message_id` set | recipients `PENDING→ACCEPTED` |
| RETRYABLE_FAILURE (budget remains) | `RETRYABLE_FAILURE` / `RETRYABLE` / true | `RETRY_WAIT`, `next_retry_at` set | new `email_outbox` row, job id `…-retry-<n+1>` |
| RETRYABLE_FAILURE (budget exhausted, `attempt_no >= EMAIL_RETRY_MAX_ATTEMPTS`) | `RETRYABLE_FAILURE` / `RETRYABLE` / **false** | `FAILED_TERMINAL` | DLQ row, `terminal_reason='retry_budget_exhausted'` |
| PERMANENT_FAILURE | `PERMANENT_FAILURE` / `PERMANENT` / false | `FAILED_TERMINAL` | DLQ row, `terminal_reason=error.type` |
| AMBIGUOUS | `AMBIGUOUS` / `AMBIGUOUS` / false | `DELIVERY_UNKNOWN` | **no** outbox row, **no** DLQ row |

The exhausted-retry path deliberately keeps `result='RETRYABLE_FAILURE'` (not `PERMANENT_FAILURE`) on that final
attempt's own row — the *error* really was retryable in nature; running out of budget is a separate, honestly-labelled
fact recorded in the transition's `reason` and the DLQ's `terminal_reason`.

### Attempt numbering

`email_messages.attempt_count` is the single source of truth, incremented **atomically inside the claim UPDATE**
(`SET attempt_count = attempt_count + 1 ... RETURNING attempt_count`) — the returned value *is* `attempt_no`. This
makes numbering race-free without relying on BullMQ's own attempt tracking (jobs are `attempts: 1` in BullMQ terms;
retries are entirely driven by PostgreSQL + new outbox rows, per spec §18/§19). `UNIQUE (email_id, attempt_no)` on
`email_delivery_attempts` is the enforced backstop.

### Retry outbox row: new row per cycle, not reused

Each retry gets a **brand-new** `email_outbox` row (status `PENDING`, `available_at = next_retry_at`, its own
never-reused job id) rather than mutating the original row. This keeps a fully auditable history (`GET
/internal/emails/:id` now returns every outbox row, oldest first) and avoids a real correctness hazard: reusing the
first attempt's job id for a retry risks BullMQ silently no-op'ing the retry's `add()` if the original job is still
cached as "completed" in Redis (not yet swept by `removeOnComplete`).

## 7. Retry classifier and schedule

`src/retry/retryClassifier.js` — pure function `classify(normalizedError) → { errorClass, retryable }`, operating on
a **normalized** signal (`code`, `smtpCode`, `httpStatus`, `type`, `ambiguous`), ready for a Phase 4 provider adapter
to call after translating its own raw errors. The Phase 3 test executor (`phase3TestExecutor.js`) bypasses this
module entirely — it returns an already-classified outcome directly, per spec §12 ("deterministic test outcomes
only") — so `classify()` is exercised on its own by unit tests with synthetic errors, exactly matching spec §16:

| Signal | Class |
|---|---|
| `ETIMEDOUT`, `ECONNRESET`, `ECONNREFUSED`, `EAI_AGAIN`, `ENOTFOUND`, `ENETUNREACH`, `EPIPE` | RETRYABLE |
| SMTP 421/450/451/452 | RETRYABLE |
| SMTP 550–554 (and any other 5xx) | PERMANENT |
| HTTP 429, HTTP 5xx | RETRYABLE |
| HTTP 4xx (other than 429) | PERMANENT |
| `ambiguous: true` | AMBIGUOUS (wins over everything else) |
| `type` in policy set (suppressed recipient, invalid scope, unauthorized raw send, sender not allowed) | POLICY |
| `type` in permanent set (invalid recipient/sender/template/provider config) | PERMANENT |
| unrecognized/unknown | RETRYABLE (conservative — still capped by the schedule, so an unknown-but-genuinely-permanent error still reaches `FAILED_TERMINAL`, just not on attempt 1) |

`src/retry/retrySchedule.js` freezes the approved table (ms): `[0, 30000, 120000, 600000, 1800000, 7200000]`
(index = delay before that attempt number; index 0 unused — attempt 1 is always immediate). `retryPolicy.js`'s
`computeRetryDelayMs(failedAttemptNo, …)` reads this table directly for attempts within range and only falls back to
a doubling formula (continuing from the table's last entry, capped at `EMAIL_RETRY_MAX_DELAY_MS`) if an operator
raises `EMAIL_RETRY_MAX_ATTEMPTS` beyond the table's length — the default (6) never exercises the fallback. Jitter is
`Math.floor(randomSource() * EMAIL_RETRY_JITTER_MS)`, uniform in `[0, jitter)`, with an injectable `randomSource` for
fully deterministic unit tests.

Verified schedule (default config, zero jitter): attempt 2 in 30s, attempt 3 in 2m, attempt 4 in 10m, attempt 5 in
30m, attempt 6 in 2h; attempt 6 failing is terminal.

## 8. Phase 4 provider boundary — production safety

**No SMTP/provider adapter exists in Phase 3.** The execution boundary (`src/execution/emailExecutor.interface.js`)
is a pure contract — `{ execute(context) → Promise<outcome> }` — with exactly one implementation in this phase,
`phase3TestExecutor.js`, which is **test-only** (deterministic fixed/sequenced/function-driven outcomes, no network
I/O, no SMTP, imported only from test files).

The chosen guard (spec §55, "worker execution engine is feature-disabled until a provider adapter is registered"):
`createEmailWorkerService`'s `resolveExecutor` parameter **defaults to `() => null`**, and `worker.role.js` (the
actual `PROCESS_ROLE=email-worker` production entrypoint) never overrides it. Consequence, verified both by an
integration test and by the manual run in §9:

- A legitimate `QUEUED`/`RETRY_WAIT` email that reaches a real worker is logged (`worker.execution_disabled`) and
  **left completely untouched** — `status` unchanged, `attempt_count` unchanged, no delivery attempt row, no
  transition. It is never faked into a send, and never turned into `FAILED_TERMINAL`/DLQ merely because Phase 4
  hasn't shipped yet.
- The BullMQ job itself completes normally (the processor returned without throwing), so it doesn't pile up as
  BullMQ-level failures either.

**Known limitation, explicitly accepted for this phase:** once a real provider is registered in Phase 4, nothing
automatically re-triggers emails that were previously skipped this way (their outbox row is already `PUBLISHED`, so
the publisher won't re-offer them). Phase 4 is expected to add a startup reconciliation sweep for
`QUEUED`/`RETRY_WAIT` messages with no non-terminal outbox activity, or operators re-submit affected work through the
DLQ/redrive tooling once Phase 6 exists. This is a deliberate, temporary state — Phase 3's job is to prove the
pipeline is reliable, not to be the final production configuration on its own.

## 9. Redis outage / recovery — verified two ways

**Automated** (`tests/integration/outboxPublisher.test.js`, `emailWorker.test.js`): a publisher pointed at an
unreachable Redis URL (`redis://127.0.0.1:1`) fails to publish, the row is released back to `PENDING` with backoff
(never lost, never marked failed on the message), and a subsequent publisher pointed at the real Redis publishes the
same row exactly once (same deterministic job id; BullMQ shows a single job, not two).

**Manual**, against the real Docker stack with all three roles running as separate processes:

```
docker compose stop redis
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:9120/ready        # 503, checks: {database:true, redis:false, ...}
curl -X POST http://127.0.0.1:9120/internal/emails ...                      # still 202
# PostgreSQL: email_outbox.status = PENDING (durable)
docker compose start redis
# within one poll interval: email_outbox.status = PUBLISHED, job appears in Redis exactly once
```
Verified end to end during this phase's implementation — see completion report for exact log lines.

## 10. Worker crash cases

| Case | What happens | Safety |
|---|---|---|
| A. crash before claim | job (or a redelivery) finds the message still `QUEUED`/`RETRY_WAIT` | claim succeeds normally, no special handling needed |
| B. crash after claim, before the executor runs | `email_messages` committed to `PROCESSING` (separate, already-committed transaction); attempt row has `started_at` but no `completed_at`/`result` | message is stuck `PROCESSING` — **documented limitation**, requires a future reconciliation sweep (not implemented in Phase 3; the architecture's optional `email-reconciliation` process is the intended home for it) |
| C. crash after the provider call succeeds, before the completion transaction commits | same as B: the completion transaction never committed, so nothing partial is visible; the earlier claim transaction's effects stand | inherently ambiguous by design — this is exactly what `AMBIGUOUS`/`DELIVERY_UNKNOWN` exists to represent once Phase 4's real executor can detect "submitted but response unknown"; Phase 3's synchronous test executor cannot literally reproduce this specific crash point (no real I/O to interrupt), but the **transaction rollback behavior is proven directly**: `tests/integration/emailWorker.test.js`'s crash-simulation test injects a failure in the exact repository call that would follow a successful provider call, confirms the transaction rolls back completely (attempt row's `completed_at`/`result` stay `NULL`), and confirms a stale redelivery for the same message is safely skipped (`in_progress`), never re-executed |

Case B/C both leave the message in `PROCESSING` with no automatic path back to `QUEUED`/`RETRY_WAIT` in this phase —
this is the direct, intended consequence of the state-guard design (only `QUEUED`/`RETRY_WAIT` are claimable, and
nothing else may write to a `PROCESSING` row except the worker instance that holds it), and is explicitly acceptable
per spec §28 ("Architecture must recognize this... Do NOT blindly resend").

## 11. DLQ

Migration `003_dlq.sql` — `email_dlq_entries` (tenant/org scoped, `email_id` FK `ON DELETE RESTRICT`, `source_queue`,
`terminal_reason`, `error_class`/`error_code`/`error_message`, `attempt_count`, `status` `OPEN|REDRIVEN|RESOLVED`,
`redrive_count`, `resolved_at`/`resolved_by_user_id`, `actor_type` default `SYSTEM`). Created **only** by
`deliveryAttempt.service.js`'s `finalizeTerminal`, in the same transaction as the `FAILED_TERMINAL` transition — so a
`FAILED_TERMINAL` email with no DLQ row, or a DLQ row for a non-terminal email, cannot occur. Duplicate-entry
protection comes from the same guard that prevents duplicate terminal processing generally: `finalizeTerminal` only
runs after `markFailedTerminalInScope`'s `WHERE status='PROCESSING'` predicate succeeds, which a stale/duplicate job
redelivery for an already-`FAILED_TERMINAL` message can never satisfy — proven in the exhausted-retry integration
test (exactly one DLQ row after the full 6-attempt cycle). No redrive/resolve API in Phase 3 — Phase 6 owns DLQ
management.

## 12. Readiness / graceful shutdown

`email-outbox` and `email-worker` now each expose an in-process `readiness.check()` (same shape as `email-api`'s;
`{ database, redis, queues }`, plus a **cached** `migrations` check reused from `email-api` — `MIGRATION_READINESS_CACHE_MS`,
default 30s, so `/ready`-equivalent checks never run a schema introspection query on every call). Neither role gained
an HTTP port in this phase (Phase 1 established none for them; the readiness object is exercised directly by
integration tests and is available to any future HTTP surface without a redesign).

`email-outbox` shutdown: stop the polling loop (awaits any in-flight tick), close queues, close Redis, close
PostgreSQL. `email-worker` shutdown: close each BullMQ `Worker` (graceful — waits for in-flight jobs, bounded by the
overall `SHUTDOWN_TIMEOUT_MS`), close queues, close Redis, close PostgreSQL.

**Correctness fix discovered in this phase:** `queue/workerFactory.js`'s `start()` previously `await`ed
`worker.run()` — but BullMQ's `Worker.run()` (with `autorun:false`) only *resolves once the worker stops* (after
`close()`). Awaiting it at startup deadlocks forever; this was unexercised in Phase 1 (no role ever called
`createWorker`) and is fixed now (`start()` fires `run()` without awaiting, logging any unexpected rejection).

**Second correctness fix:** BullMQ's `Worker` hardcodes `shared:false` on the connection it's given (unlike `Queue`,
which correctly respects an externally-owned/shared connection) — `Worker.close()` unconditionally quits whatever
connection object it received. `worker.role.js` therefore gives its two Workers (critical, transactional) **each
their own dedicated Redis connection**, never the connection used for readiness pings or shared with another Worker;
sharing one connection across two Workers would race to close the same client during shutdown.

## 13. Environment variables added

| Variable | Default | Purpose |
|---|---|---|
| `EMAIL_CRITICAL_WORKER_CONCURRENCY` / `EMAIL_TRANSACTIONAL_WORKER_CONCURRENCY` | `0` (unset → falls back to `EMAIL_WORKER_CONCURRENCY`) | optional per-queue concurrency override |
| `EMAIL_OUTBOX_CLAIM_STALE_MS` | `60000` | how long a claimed-but-unpublished row is treated as "in flight" before reclaim |
| `EMAIL_OUTBOX_PUBLISH_RETRY_BASE_MS` / `_MAX_MS` | `2000` / `60000` | backoff for a failed *publish* attempt (distinct from the business retry schedule) |
| `EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS` | `20` | after this many failed publish attempts, the outbox row becomes `PUBLISH_FAILED` (message untouched) |
| `EMAIL_OUTBOX_DEGRADED_LOG_INTERVAL_MS` | `10000` | minimum gap between "publishing is degraded" warn-level log lines during a sustained outage |
| `MIGRATION_READINESS_CACHE_MS` | `30000` | cache TTL for the `/ready`-equivalent "schema up to date" check |

`EMAIL_RETRY_MAX_ATTEMPTS`/`_BASE_DELAY_MS`/`_MAX_DELAY_MS`/`_JITTER_MS` and `EMAIL_OUTBOX_POLL_INTERVAL_MS`/`_BATCH_SIZE`
already existed (validated since Phase 1, consumed starting this phase).

## 14. Manual verification commands

```bash
cd Desktop/service/asynchronous-email-service
docker compose up -d
npm run migrate            # applies 003_dlq.sql on top of 001/002

PROCESS_ROLE=email-api npm start &
PROCESS_ROLE=email-outbox npm start &
PROCESS_ROLE=email-worker npm start &
TOKEN=$(grep '^INTERNAL_SERVICE_TOKEN=' .env | cut -d= -f2)

curl -s -X POST http://127.0.0.1:9120/internal/emails \
  -H "Authorization: Bearer $TOKEN" -H "X-Tenant-Id: 500" -H "X-Organization-Id: 600" \
  -H "Idempotency-Key: verify-1" -H "Content-Type: application/json" \
  -d '{"event_code":"payment.received","template_code":"payment_received",
       "recipients":[{"type":"to","email":"customer@example.com"}],"data":{},"priority":"transactional"}'
# -> 202 {"email_id":"1","status":"QUEUED"}

sleep 2
curl -s http://127.0.0.1:9120/internal/emails/1 -H "Authorization: Bearer $TOKEN" -H "X-Tenant-Id: 500" -H "X-Organization-Id: 600"
# email.status: QUEUED (untouched -- no provider registered); outbox[0].status: PUBLISHED

docker exec aes-postgres psql -U triostack -d triostack_email \
  -c "SELECT id,status,attempt_count FROM email_messages WHERE id=1;" \
  -c "SELECT id,status,job_id,published_at FROM email_outbox WHERE email_id=1;" \
  -c "SELECT * FROM email_delivery_attempts WHERE email_id=1;" \
  -c "SELECT * FROM email_status_transitions WHERE email_id=1;" \
  -c "SELECT * FROM email_dlq_entries WHERE email_id=1;"

docker exec aes-redis redis-cli --scan --pattern 'triostack:email:email-transactional:*'

# Redis outage / recovery
docker compose stop redis
curl -s -w "\n%{http_code}\n" http://127.0.0.1:9120/ready          # 503, redis:false
curl -s -X POST http://127.0.0.1:9120/internal/emails ... -H "Idempotency-Key: verify-2" ...   # still 202
docker exec aes-postgres psql -U triostack -d triostack_email -c "SELECT status FROM email_outbox WHERE email_id=2;"  # PENDING
docker compose start redis
sleep 3
docker exec aes-postgres psql -U triostack -d triostack_email -c "SELECT status,job_id FROM email_outbox WHERE email_id=2;"  # PUBLISHED
```

Test commands:
```bash
npm test                                                                        # 146 unit tests, no infra
npm run lint
INTEGRATION_TESTS=1 DATABASE_URL=postgres://triostack:triostack@127.0.0.1:5440/triostack_email \
  REDIS_URL=redis://127.0.0.1:6390 npm run test:integration                     # 36 tests, real Postgres+Redis+BullMQ
```
`test:integration` (and `test:all`) now pass `--test-force-exit` to Node's test runner — see §15.

## 15. Deviations / decisions

- **Job id delimiter changed from `:` to `-`** (§3) — a genuine bug fix, not a style choice; the colon form cannot
  work with real BullMQ. `docs/architecture.md §7` updated; this is the only change to a previously frozen contract
  in this phase, and it was necessitated by discovering the frozen value was factually incompatible with the
  infrastructure it names.
- **`queue/workerFactory.js`'s `start()` made synchronous/fire-and-forget** (§12) — the previous `await worker.run()`
  was an unexercised deadlock from Phase 1.
- **`worker.role.js` gives each Worker its own Redis connection** rather than sharing the role's readiness connection
  — required by BullMQ's own `shared:false` behavior on `Worker`, discovered while making Phase 3's tests exercise
  real workers for the first time.
- **`npm run test:integration` / `test:all` now pass `--test-force-exit`.** Extensive investigation (isolated
  reproductions of every connection-sharing pattern used, each of which cleanly settles to zero active handles on its
  own) confirms the full test *behavior* is correct; something in Node's test runner / BullMQ's stalled-check timer
  interaction does not release the process on its own after **many** sequential real Worker lifecycles in one
  process. This is test-harness cleanliness, not a product defect — no assertion in any of the 36 integration tests
  is affected, and the flag does not change what is tested, only that the process exits once the run is complete.
- **`EMAIL_OUTBOX_PUBLISH_MAX_ATTEMPTS`, staleness/backoff windows** — not explicitly named in Phase 0/1's frozen
  contracts; added as new, additive configuration per spec §7/§30's explicit invitation to do so.
- **`GET /internal/emails/:id` now also returns `attempts` and `dlq` arrays** — purely additive (no existing field
  changed or removed); verified against Phase 2's own integration tests, which assert specific fields, never an
  exact key set.

## 16. Known risks / blockers

- Worker crash cases B/C (§10) leave a message durably stuck `PROCESSING` with no automatic recovery path in this
  phase — explicitly documented as requiring a future reconciliation sweep, not implemented here per the phase
  boundary.
- The "production default, no executor" state (§8) has no automatic re-trigger once Phase 4 registers a real
  provider; affected `QUEUED`/`RETRY_WAIT` messages (from running `email-worker` against real traffic before Phase 4
  ships) need either a Phase 4 reconciliation pass or manual resubmission.
- `email-bulk` queue is verified to exist but has no producer or consumer yet (correct for this phase; the dedicated
  bulk phase owns it).

## 17. Phase 4 handoff

Phase 4 implements the first real `EmailExecutor` (SMTP via `providers/smtp/smtp.adapter.js`, satisfying
`src/execution/emailExecutor.interface.js` exactly) and registers it with `worker.role.js`'s `resolveExecutor`,
turning off the "feature-disabled" path for real. It should: translate real Nodemailer/SMTP errors into the
normalized shape `src/retry/retryClassifier.js` already expects (`code`/`smtpCode`/`httpStatus`/`type`) rather than
inventing a second classification scheme; add `email_provider_configs`/`email_sender_identities` (encrypted
credentials, never in the send payload); and address the §8/§16 reconciliation gap for messages that were left
`QUEUED`/`RETRY_WAIT` while no provider existed. No changes are needed to the outbox publisher, the worker's state
guards, the retry schedule, or the DLQ path — Phase 4 only needs to supply the executor.
