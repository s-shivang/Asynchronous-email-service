# Phase 6 — Delivery Administration, Message History, Delivery Attempts, DLQ Management & Redrive

Status: **COMPLETE — awaiting approval before Phase 7**

Phase 6 adds the operational/admin surface for inspecting and safely managing email delivery: paginated message
history with filtering/search, message detail, delivery-attempt and status-transition history, DLQ list/detail, and
a transactional, concurrency-safe DLQ redrive. It adds **no new tables** — every field Phase 6 needed (DLQ audit
columns, provider/sender scoping) was already in migrations 002-004; this phase is read/query/transition logic plus
one new index.

```
GET  /internal/emails                    -> paginated, filtered message list
GET  /internal/emails/:id                 -> message detail (recipients + attempts + transitions + outbox + DLQ) -- UNCHANGED contract, unmodified since Phase 2
GET  /internal/emails/:id/attempts        -> delivery-attempt history alone
GET  /internal/emails/:id/transitions     -> status-transition history alone
GET  /internal/dlq                        -> paginated, filtered DLQ list
GET  /internal/dlq/:id                    -> DLQ detail (record + associated email + recipients + attempts + transitions)
POST /internal/dlq/:id/redrive            -> transactional, revalidated, concurrency-safe redrive
GET  /internal/email-delivery/summary     -> scoped operational counts (optional, implemented)
```

## 1. Message-list contract

`GET /internal/emails` (`email.repository.js#listInScope`/`countInScope`, `emailQuery.service.js#listInScope`,
`internalEmail.controller.js#list`). Tenant/org scoped (`WHERE tenant_id = $1 AND organization_id = $2`, never `id`
alone). Filters — every one whitelisted and validated by
`src/validators/deliveryAdminRequest.js#buildMessageListQuerySchema`, an unrecognized query key is rejected with
`400`, never silently ignored:

`status`, `priority`, `content_mode`, `event_code`, `template_code`, `provider_config_id`, `sender_identity_id`,
`recipient` (matched against `email_recipients.normalized_email`, itself tenant/org-scoped via an `EXISTS`
subquery — never an unbounded cross-tenant scan), `created_from`/`created_to` (ISO 8601, `created_from` must not be
after `created_to`), `request_id`, `idempotency_key`.

Sort is hardcoded `created_at DESC, id DESC` (id as a stable tiebreaker) — no caller-chosen sort column exists at
all, which is the simplest way to satisfy "avoid dynamic unsafe ORDER BY construction, whitelist sortable columns"
(spec §29): there is nothing to whitelist because nothing is ever accepted.

## 2. Pagination

```json
{ "success": true, "data": { "items": [...], "pagination": { "page": 1, "limit": 50, "total": 213, "total_pages": 5 } } }
```

`limit` defaults to `EMAIL_ADMIN_LIST_DEFAULT_LIMIT` (50) and is **always** clamped to
`[1, EMAIL_ADMIN_LIST_MAX_LIMIT]` (200) — server-side, in `emailQuery.service.js`/`dlqAdmin.service.js`, not merely
validated at the HTTP layer, so an unbounded table read is structurally impossible even if a future caller bypasses
the zod schema. `page` floors at `1`. The pagination object is emitted in `snake_case` (unlike the `camelCase`
presenter objects elsewhere), matching this exact envelope shape and the top-level response-field convention this
API already uses (e.g. `accept()`'s `email_id`).

## 3. Message-detail response

`GET /internal/emails/:id` — **the existing Phase 2 endpoint, extended, never duplicated** (spec §2's explicit
instruction). Its response shape is unchanged: `{ email, recipients, transitions, outbox, dlq }`. Phase 6 only adds
fields to the nested presenter objects (`presentRecipient` gains `providerRecipientId`/`errorCode`; `presentAttempt`
gains `provider`/`providerConfigId`; `presentDlqEntry` gains `emailId`/`lastRedrivenAt`/`redrivenByUserId`/
`resolvedByUserId`/`resolutionNote`/`actorType`/`updatedAt`) — purely additive, verified against the same assertions
Phase 2/3's own integration tests already make (none of them assert an exact key set, only specific fields).

List rows are deliberately smaller than the detail response (spec §27): `subject`, `rendered_html`/`rendered_text`,
and `template_data` are never selected by `listInScope`'s SQL in the first place, not merely omitted by the
presenter — there is no code path where a list row could accidentally leak them.

## 4. Delivery-attempt history

`GET /internal/emails/:id/attempts` — 404s (via `assertEmailInScope`) before ever querying attempts if the email
doesn't exist in the caller's own scope, so a cross-tenant probe learns nothing. Ordered by `attempt_no` (the
existing `listByEmailInScope` query, unchanged). Exposes `provider`/`providerConfigId`/`result`/`errorClass`/
`errorCode`/`retryable`/`startedAt`/`completedAt`/`nextRetryAt`/`providerResponseReference` — the last of these is
already bounded/sanitized at write time (`deliveryAttempt.service.js`'s `sanitizeReference`, Phase 3) to a short JSON
blob (`{messageId, responseCode, acceptedCount, rejectedCount}`), never a raw SMTP transcript, never a credential.

## 5. Status-transition history

`GET /internal/emails/:id/transitions` — same 404-before-query scoping. Returns the immutable, append-only
`email_status_transitions` history verbatim (`fromStatus`, `toStatus`, `reason`, `actorType`, `userId`, `requestId`,
`createdAt`) — nothing in Phase 6 ever `UPDATE`s or `DELETE`s a transition row; redrive appends a new one
(`dlq_redrive`), exactly like every other transition in this service.

## 6. DLQ list/detail

`GET /internal/dlq` — same shape as the message list: tenant/org scoped, paginated, whitelisted filters (`status`,
`error_class`, `error_code`, `source_queue`, `created_from`/`created_to`), sorted `created_at DESC, id DESC`.

`GET /internal/dlq/:id` — the DLQ record plus its associated email, recipients, attempts, and transitions in one
call (`dlqAdmin.service.js#getDetailInScope`), same "don't make an operator make five calls to understand one
failure" reasoning as the message-detail endpoint. Scoped by `tenant_id + organization_id` at the DLQ row itself
**and** at every joined query (never queried globally and compared afterward, per spec §16's explicit warning).

## 7. Redrive eligibility

`assertRedriveEligible` (`dlqAdmin.service.js`), run inside the redrive transaction under a row lock, in order:

1. `dlqEntry.status === 'OPEN'` — otherwise `409 CONFLICT` (already redriven/resolved).
2. `dlqEntry.redrive_count < EMAIL_DLQ_MAX_REDRIVES` (default `3`) — otherwise `422 UNPROCESSABLE`. Bounded, never an
   infinite manual retry loop.
3. The email (row-locked, `emails.repository.js#lockByIdInScope`) exists in scope — otherwise `404`.
4. `email.status === 'FAILED_TERMINAL'` — **one predicate covers every other ineligible state spec §17 lists**:
   `CANCELLED` (never redrive a cancelled send), `ACCEPTED`/any success state (never re-redrive a message that
   already succeeded), `DELIVERY_UNKNOWN` (spec §19 — ambiguous delivery must **never** be blind-redriven; it may
   already have reached the recipient), and any still-active state (`QUEUED`/`RETRY_WAIT`/`PROCESSING`) that has no
   business being redriven at all. Anything other than `FAILED_TERMINAL` is `409 CONFLICT`.
5. `email.content_mode === 'RAW'` — otherwise `422 UNPROCESSABLE` (spec §18, the Phase 7 boundary: a `TEMPLATE`
   message cannot be safely rendered yet, and a DLQ entry existing must never be treated as license to fake a
   render).
6. **Provider/sender revalidation reuses Phase 4's `providerSelection.service.js` completely unchanged**, built
   against the *same transaction client* the email row is locked on (not the connection pool) so the read is part of
   the same atomic snapshot as the lock. This single call covers "provider config still exists", "provider active",
   "sender identity exists", "sender active", and "current provider/sender scope" (spec §17) — none of it is
   reimplemented here, and a failure surfaces as `422 UNPROCESSABLE`.

## 8. Redrive transaction design

One `db.withTransaction`, in order:

1. `repositories.dlq.lockByIdInScope` — `SELECT ... FOR UPDATE`, the first concurrency guard (§9).
2. `assertRedriveEligible` (§7), including the provider/sender check against the same client.
3. `repositories.dlq.redriveInScope` — atomic `UPDATE ... SET status='REDRIVEN', redrive_count = redrive_count + 1,
   last_redriven_at = now(), redriven_by_user_id = $x WHERE id = $1 AND status = 'OPEN'` — the second concurrency
   guard, matching every other state-guard in this codebase (`claimForProcessingInScope`, `markAcceptedInScope`,
   ...).
4. `repositories.emails.markRedrivenToRetryWaitInScope` — a **new**, dedicated `FAILED_TERMINAL -> RETRY_WAIT`
   transition (see §9's "deviation" for why this isn't `markRetryWaitInScope` reused).
5. `repositories.statusTransitions.append` — `fromStatus: "FAILED_TERMINAL", toStatus: "RETRY_WAIT", reason:
   "dlq_redrive"`, `attemptNo` set to the email's current `attempt_count` (never reset — see below), `metadata:
   { dlq_entry_id }`.
6. `repositories.outbox.insertPending` — a **new** `PENDING` row, job id `buildJobId.emailRetry(emailId,
   attempt_count + 1)` (never reusing an old id). **This is the only queue-facing side effect of a redrive — there
   is no `Queue.add()` call anywhere in `dlqAdmin.service.js`.** The unchanged, existing outbox publisher (Phase 3)
   picks this row up on its next poll exactly like any other `PENDING` row and does the actual `Queue.add()`.
   PostgreSQL → Outbox remains the one and only execution path (spec §20).

`attempt_count` is **never reset** by a redrive — it stays the true total number of provider invocations ever made
for the message (the message-list `attempt_count` column, spec §7, depends on this staying accurate). A consequence,
deliberately accepted: if a redriven message fails again and its `attempt_count` has already reached
`EMAIL_RETRY_MAX_ATTEMPTS`, the existing (unchanged) `retryableFailure()` retry-budget check sends it straight back
to `FAILED_TERMINAL` + a **new** DLQ entry rather than scheduling another automatic retry — an operator who wants
another attempt simply redrives again, bounded by `EMAIL_DLQ_MAX_REDRIVES`.

## 9. Redrive concurrency protection

Two independent, layered guards (spec §21):

1. **Row lock** (`FOR UPDATE` on the DLQ entry) inside the transaction serializes two concurrent redrive requests
   for the same entry — the second request's transaction blocks until the first commits or rolls back.
2. **Conditional UPDATE** (`WHERE status = 'OPEN'`) is the actual storage-level guarantee: once the first
   transaction commits (`OPEN -> REDRIVEN`), the second transaction's row lock is released and it re-reads the now-
   `REDRIVEN` row, so its own `assertRedriveEligible` check (step 1: `status === 'OPEN'`) fails with `409 CONFLICT`
   before it would even reach the `redriveInScope` UPDATE. Verified for real against Postgres:
   `tests/integration/dlqRedrive.test.js`'s concurrent-redrive test fires two simultaneous `POST .../redrive`
   requests and asserts exactly one `200` and one `409`, with exactly one `PENDING` outbox row created — never a
   duplicate send. No in-memory mutex anywhere; the guarantee is entirely PostgreSQL's.

## 10. DLQ lifecycle

```
OPEN  --(redrive, eligible)-->  REDRIVEN  --(the redriven message reaches ACCEPTED)-->  RESOLVED
```

`RESOLVED` is set **only** on confirmed successful provider acceptance (spec §24's preferred model, chosen over
retaining `REDRIVEN` indefinitely) — `deliveryAttempt.service.js#success()` now also calls
`repositories.dlq.resolveRedrivenByEmailInScope` inside the **same transaction** as the `ACCEPTED` transition (a
safe no-op for the overwhelming majority of successful sends, which were never in the DLQ). It is never set merely
because work was requeued.

**Redrive failure preserves history rather than erasing it** (spec §25's preferred model): if a redriven message
fails terminally again, the *existing* `permanentFailure()`/exhausted-`retryableFailure()` path (unchanged) creates
a **new** `email_dlq_entries` row via the same `dlq.create()` call Phase 3 always used — the original entry stays
permanently `REDRIVEN` (an honest record: "this redrive was attempted, and did not resolve the message"), and the
new `OPEN` entry represents the fresh failure, ready for its own redrive decision. There is no mutable single row
that overwrites the sequence of failures — an operator can walk `email_dlq_entries` for one `email_id` and see the
full history.

## 11. Security / scope

Every Phase 6 repository query filters by `tenant_id + organization_id` (never `id` alone) — `email.repository.js`'s
`buildListWhere`, `dlq.repository.js`'s `buildListWhere`, `lockByIdInScope`, `findByIdInScope`. A cross-tenant probe
against any Phase 6 endpoint returns `404`, never `403` (which would confirm the resource exists under a different
scope). List endpoints never expose `subject`/`rendered_html`/`rendered_text`/`template_data` (§3); no endpoint ever
selects `encrypted_config` or any credential column.

## 12. BFF route map

| BFF route | Method | Downstream route | Permission |
|---|---|---|---|
| `/api/email/messages` | GET | `/internal/emails` | `email_delivery.view` |
| `/api/email/messages/:id/attempts` | GET | `/internal/emails/:id/attempts` | `email_delivery.view` |
| `/api/email/messages/:id/transitions` | GET | `/internal/emails/:id/transitions` | `email_delivery.view` |
| `/api/email/dlq` | GET | `/internal/dlq` | `email_dlq.manage` |
| `/api/email/dlq/:id` | GET | `/internal/dlq/:id` | `email_dlq.manage` |
| `/api/email/dlq/:id/redrive` | POST | `/internal/dlq/:id/redrive` | `email_dlq.manage` |
| `/api/email/delivery/summary` | GET | `/internal/email-delivery/summary` | `email_delivery.view` |

Implemented in `bff-service-triostack-suite`: `asyncEmail.controller.js` gained `listMessages`/`getMessageAttempts`/
`getMessageTransitions`/`listDlq`/`getDlq`/`redriveDlq`/`getDeliverySummary`, each a thin `relay()` call — **no new
proxy implementation**, `asyncEmailProxy.service.js` itself is completely unchanged from Phase 5. List endpoints use
an explicit `buildParams` allow-list (`messageListParams`/`dlqListParams`/`summaryParams`) matching this service's
own validator field-for-field, so an unapproved query key never reaches the downstream service as an unbounded
proxy of `req.query`.

## 13. Phase 7 handoff

Phase 6 deliberately implements no template backend (`email_templates`, versions, layouts, renderer, preview,
test-send), no bulk (`email_bulk_jobs`, chunks), and no webhooks/suppression (Phase 10). The `TEMPLATE`-mode redrive
rejection (§7 step 5) is the one place Phase 6 actively enforces the Phase 7 boundary rather than merely not
touching it — once template rendering exists, that single `content_mode !== 'RAW'` check in
`assertRedriveEligible` is the one line that needs revisiting (and likely relaxing, once a render path exists) to
allow `TEMPLATE`-mode redrive.

**Do not start Phase 7 work in this session.**
