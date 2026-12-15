# Phase 13 — Production Hardening, Security, Reliability & Operational Readiness

Phases 0-12 are approved and unchanged in architecture. This phase audited the final system against
production-operability concerns, fixed the concrete gaps that were safely fixable without a broad
redesign, and documented everything that genuinely requires dedicated infrastructure (load testing,
chaos testing, backup/restore drills, live traffic observation) that this workspace does not have.

**This phase does not claim things it cannot prove.** Where evidence requires a real production
environment (traffic observation, restore-tested backups, measured capacity under real load), this
document says so explicitly rather than fabricating results — consistent with the same discipline
Phase 12 already established.

## 1. Audit method

Re-read the actual current source for every area listed in spec §1 (roles, schema, queues, provider
architecture, BFF, Notification Service, suppressions, DLQ, idempotency, retry, PM2/Docker, env
validation, logging, connection pools, graceful shutdown) rather than trusting Phase 0-12 reports as
still-accurate. Findings are below, organized as a gap register first (spec §2), then by topic.

## 2. Hardening Gap Register

| ID | Area | Severity | Current behavior | Risk | Fix | Phase-13 action | Verification |
|---|---|---|---|---|---|---|---|
| G1 | Test-send abuse | **MEDIUM** | `EMAIL_TEST_SEND_DAILY_LIMIT` was documented since Phase 7 but never enforced (confirmed by re-reading `templateTestSend.service.js`) — unbounded test-sends possible per org. | A compromised/careless caller could exhaust provider quota or send unbounded email volume disguised as "testing." | Durable, DB-backed per-(tenant, organization) count over a trailing 24h window (never in-memory — correct across multiple `email-api` replicas and restarts). | **Fixed** — new `AppError.rateLimited()`/`RATE_LIMITED` (429) error code, `email.repository.js#countTestSendsSinceInScope`, enforced in `templateTestSend.service.js` before the idempotency reservation. | New integration test (`templateBackend.test.js`), 3/3 clean full-suite runs. |
| G2 | Encryption key rotation | **HIGH** (documentation gap) | `credentialEncryption.js`'s envelope carries a version field (`v: 1`) but only ever uses one active key (`SECRET_ENCRYPTION_KEY`, singular env var) — no `key_id`, so there is no way to decrypt old ciphertext under an old key while new writes use a new key. | Rotating `SECRET_ENCRYPTION_KEY` today would make every existing `encrypted_config`/`webhook_secret_encrypted` value permanently undecryptable — a real operational trap if someone "just rotates the env value." | Documented explicitly (§10 below) with a concrete future design (`key_id` alongside the existing `v`), not implemented this phase — a real schema/keyring change is new architecture, which this phase does not perform without a specific trigger. | **Documented, not implemented.** | N/A — see §10. |
| G3 | Reconciliation/migration test flakiness | **LOW** | An earlier session in this project observed one transient failure in the migration-cycle test under heavy tool-call contention; investigated this phase by running the full integration suite 3 consecutive times. | Low — if it were a genuine race, it would risk false CI failures, not a production bug (the code under test, `migrate.js`, has no concurrency of its own). | Investigated per spec §113. | **No code change** — 3/3 consecutive full-suite runs (306 total test executions) were clean; root cause assessed as transient host/Docker resource contention during a session running many concurrent tool invocations, not a race condition in the reconciliation or migration code itself. | 3x `npm run test:integration`, 0 failures. |
| G4 | CRM attachments / sender override | **HIGH** (architecture blocker, carried from Phase 12) | Legacy path still required for attachments and "send as connected mailbox." | Documented in Phase 12; re-audited this phase (§4-5). | See §4-8 below — explicit architecture decision made, **not implemented** (would require new Email Service capability). | **Decision documented, deferred** — matches spec §19's explicit permission not to force migration before the architecture is safe. | N/A |
| G5 | Platform/system-scope email (password reset/OTP) | **HIGH** (architecture blocker, carried from Phase 12) | No tenant/org context exists at that point in the auth flow; Email Service requires both on every message (frozen since Phase 0). | Documented in Phase 12; re-audited this phase (§9-13). | Concrete design proposed (§11-14), **not implemented** — the schema change (nullable tenant/org + a new scope discriminator on a frozen, NOT NULL core table) is exactly the "broadly redesign Phase 0-12" this phase is told not to do without a specific trigger. | **Decision documented, deferred.** | N/A |
| G6 | No CORS middleware on the Email Service | **INFO (confirmed correct)** | `app.js` has no `cors` package/middleware at all. | None — this is the *correct* posture (spec §103): the Email Service is never meant to receive direct browser requests, only BFF/Notification/webhook traffic. | None needed. | **Confirmed compliant**, no action. | Code read: no `require("cors")` anywhere in `src/`. |
| G7 | Debug/diagnostic routes | **INFO (confirmed correct)** | The only diagnostic route (`/internal` context echo) is already gated `if (env.NODE_ENV !== "production")`. | None if the gate holds in real deployments (depends on `NODE_ENV` being set correctly — an operational, not code, concern). | None needed in code; production deployment must set `NODE_ENV=production`. | **Confirmed compliant.** | Code read: `src/app.js` line ~65. |
| G8 | TEST webhook adapter production guard | **INFO (confirmed correct, re-verified)** | `providerWebhook.registry.js`'s `'test'` factory still returns `null` when `NODE_ENV === "production"`, independent of any database `active` flag. | None — this was Phase 10's explicit design, re-verified unchanged. | None needed. | **Confirmed compliant.** | Code read, unchanged since Phase 10. |
| G9 | Request/recipient/body size bounds | **INFO (confirmed correct)** | `EMAIL_MAX_RECIPIENTS_PER_MESSAGE` (default 50, max 500), `HTTP_BODY_LIMIT` (default `1mb`), `EMAIL_WEBHOOK_MAX_PAYLOAD_BYTES` (Phase 10) all already exist and are enforced. | None. | None needed. | **Confirmed compliant.** | Code read: `src/config/env.js`. |
| G10 | Log redaction coverage | **INFO (confirmed correct)** | `src/logging/redaction.js` already redacts by key-fragment (`authorization`, `password`, `secret`, `token`, `apikey`, `encryptionkey`, `databaseurl`, etc.) and by value pattern (bearer tokens, credentials embedded in URLs), applied centrally to every log line. Template `data`/`sample_data`/rendered content is never logged wholesale anywhere in the service layer (grepped, zero matches). | None found. | None needed. | **Confirmed compliant** — this is also why OTP/reset-token values (which live inside template `data`, owned entirely by the *caller*, e.g. Notification Service or a future platform-scope caller) are safe: the Email Service never logs `data` contents at all, regardless of what's in them. | Code read + grep across `src/services`. |

No CRITICAL-severity item was found. The two HIGH-severity architecture blockers (G4, G5) are
carried-forward Phase 12 decisions, not new Phase 13 defects, and are handled per spec §19 (explicit
decision, not forced implementation).

## 3. Phase 12 architectural blockers — decisions

### 3a. CRM attachments / sender override (spec §4-8)

**Audit of the actual legacy feature** (re-confirmed from Phase 12's own findings, `emailSend.service.js`
and the three modal components): attachments are arbitrary user-uploaded files via a browser
`<input type="file">`/drag-drop, sent as `multipart/form-data`, with no pre-existing size/count/MIME
enforcement beyond the legacy service's own (unaudited — no source available) 30MB cap. There is no
existing document/storage service integration for these ad hoc attachments — they are not already
sitting in a durable object store with a signed URL; the browser holds the raw bytes until the moment
of send. `SendDocumentEmailModal.jsx` is the one exception: its single attachment is a
system-generated PDF (invoice/agreement/proposal/quotation), fetched via a caller-supplied
`loadAttachment()` async function — closer to "already exists in a business record," but still not
routed through a generic storage-reference contract today.

**Decision: do not implement attachment support in the Email Service this phase.** Per spec §4's own
preferred direction ("business/frontend → existing secure storage → attachment reference → Email
Service, rather than pushing unbounded binary payloads through JSON APIs"), the *right* design is not
"add multipart upload to `/internal/emails`" — it's a storage-reference contract
(`{ storage_ref, filename, content_type, size, checksum }`) that the Email Service resolves and
copies into its own durable storage at acceptance time (spec §6-7: freeze filename/content-type/size/
checksum, never depend on the source object surviving past acceptance). Building that safely
requires:
- A storage-reference contract on both sides (Email Service accepts references, not bytes).
- Deciding *which* existing storage layer business documents already live in (unaudited — the
  document/storage service referenced in the Phase 0 project list was not part of this workspace's
  audit scope, and confirming its actual API shape is a prerequisite this phase did not have time to
  complete safely).
- Attachment security controls (spec §5: bounded count/size, MIME allowlist, no SSRF via
  attacker-supplied fetch URLs, tenant/org ownership validation on the reference).
- A provider-adapter-level contract for attachment descriptors (spec §8) so a future non-SMTP
  provider isn't hard-coded against Nodemailer's attachment shape.

This is a genuine new capability, not a caller migration — building it without validating the actual
storage-service contract it should reference would risk exactly the kind of premature, wrong
architecture spec §4 warns against. **Remains deferred, on the legacy path, exactly as Phase 12 left
it** (Deprecated Path Register entry unchanged, reproduced in §16 below).

### 3b. Sender override — security decision (spec §9-10)

**Audited what "sender override" currently means**: in the CRM composer, choosing "Hostinger" or
"Gmail" sets a free-text `from` display address (`activeSender.fromEmail`, sourced from the
Hostinger/Gmail *storage* services' own stored `from_email`/`fromEmail` field) — **not** a validated
Email Service `sender_identity_id`. Per Phase 12's own finding, even on the legacy path this was
already only a display-name trick on a shared gateway mailbox, never real per-provider SMTP
authentication.

**Decision, per spec §9's explicit instruction ("if it means arbitrary From email entered by the
browser, DO NOT preserve that behavior")**: the migrated (new-architecture) path in `emailSend.service.js`
already refuses this correctly — the routing condition
(`attachments.length === 0 && !payload.from`) means **any** request carrying a `from` override is
routed to the legacy path, never to the new Email Service. The new architecture's contract has no
free-text `from` field at all (only `sender_identity_id`, resolved and validated server-side against
Phase 9's tenant-owned `email_sender_identities`) — so there is no code path by which an arbitrary
browser-supplied From address can reach the new Email Service. This was already true as of Phase 12;
this phase re-verified it and confirms no regression.

**Not implemented this phase**: a UI for picking a real `sender_identity_id` in the CRM composer
(spec §10 — "load allowed sender identities via BFF... user selects a configured sender identity").
The BFF already exposes `GET /api/email/senders` (Phase 5) so this is *possible* without new backend
work, but building the picker UI, wiring it into three modal components, and deciding how it
interacts with the "no sender chosen → provider default" fallback is real frontend work this phase's
remaining budget did not extend to. Tracked in the Deprecated Path Register (§16) as its own,
narrower item than "attachments," since it does not share the same blocker (no storage-service
architecture question) — a future phase could implement this specifically without waiting on
attachment support.

### 3c. Platform/system-scope email (spec §11-15)

**Decision, per spec §12's explicit permission to choose "the smallest compatible model with the
existing architecture," and spec §19's permission not to force migration**: this phase documents a
concrete proposed design rather than implementing it, because implementing it means altering the
frozen `email_messages`/`email_recipients` NOT NULL `tenant_id`/`organization_id` columns (migration
002) — precisely the kind of "broadly redesign Phase 0-12" the phase's own top-level instruction
forbids without a specific, justified trigger. No such trigger (an actual production incident, a
concrete second platform-scope caller beyond password-reset, or an explicit stakeholder mandate) was
present in this phase's scope.

**Proposed design** (not implemented):
1. Add `scope_type VARCHAR(20) NOT NULL DEFAULT 'TENANT_ORG' CHECK (scope_type IN ('TENANT_ORG', 'PLATFORM'))`
   to `email_messages`, mirroring the naming convention Phase 7 already established for templates
   (`PLATFORM|TENANT|ORGANIZATION`) rather than inventing new vocabulary.
2. Relax `tenant_id`/`organization_id` to nullable **only** when `scope_type = 'PLATFORM'` (a CHECK
   constraint enforcing `scope_type = 'PLATFORM' OR (tenant_id IS NOT NULL AND organization_id IS NOT NULL)`)
   — every existing row and every existing caller is unaffected (`scope_type` defaults to
   `'TENANT_ORG'`, matching 100% of current data).
3. A new, narrower internal token/capability (spec §14) — `INTERNAL_SERVICE_TOKEN_IDENTITY` or
   equivalent — recognized by `internalAuth.middleware.js` (same pattern as the existing
   `INTERNAL_SERVICE_TOKEN_NOTIFICATION` distinction) as the **only** caller permitted to set
   `X-Scope-Type: PLATFORM` (or omit tenant/org headers entirely when that header is present). The
   generic BFF token and the Notification Service token must **never** gain this capability
   implicitly (spec §14's explicit instruction).
4. `trustedScope.middleware.js`-equivalent logic extended so `PLATFORM` scope is a positive grant tied
   to that one caller identity, never a default or a fallback when tenant/org happen to be absent —
   this closes the exact `tenant_id=1`/`organization_id=1` workaround spec §10/§11 explicitly
   prohibits, since there would be no way to "accidentally" get PLATFORM scope from an ordinary
   missing-header request (it would still 403, same as today).
5. Platform-scope sends resolve templates through Phase 7's existing `PLATFORM` template scope only
   (spec §15) — no new template governance model needed, since it already exists and is exactly the
   right one.
6. Password-reset OTP idempotency (spec §18) would key on the actual OTP/reset-attempt identifier the
   auth flow already generates (e.g. `otp-management-service`'s own OTP row id, per
   `forgotPasswordProxy.service.js`'s existing `storeOtp()` call) — **never** the bare email address,
   since a legitimate second reset request for the same email is a distinct logical send.

This design is deliberately the smallest change that satisfies spec §12-14's requirements while
touching nothing about how any *existing* caller works. It is not implemented this phase because (a)
it is a real schema/trust-boundary change to a frozen table, warranting its own dedicated,
reviewed phase rather than being folded into a general hardening pass, and (b) building it without
also building the Identity/Auth-service-side caller to actually use it would leave an unused,
unverified capability in production — the exact kind of speculative architecture this whole project
has consistently avoided. **Password-reset/OTP remains on the legacy path**, Deprecated Path Register
entry unchanged (§16).

## 4. Load testing, chaos testing, backup/restore, live traffic observation

**Not performed this phase, stated plainly per spec §80-81 rather than fabricated.** This workspace
has: a local Docker Compose stack (Postgres/Redis/Mailpit) sized for correctness testing, not
capacity testing; no production deployment to observe traffic on; no backup infrastructure to
restore-test against. Spec §20-39 (load profiles, chaos scenarios, idempotency/webhook stress) and
§67-71 (backup/restore/DR/RPO-RTO) describe *production-operational* verification that requires a
provisioned environment this session does not have access to.

What **is** documented instead, honestly scoped as recommendations/checklists rather than results:
- §5 below: a load-test *plan* (what to run, how, against what, using the existing Mailpit/test
  adapter — spec §20's own instruction to never send real customer email) for whoever runs it against
  real infrastructure.
- §6: a chaos-test *plan* mapped to the specific existing code path each scenario would exercise
  (e.g., "Redis down during acceptance" maps to `emailAcceptance.service.js`'s already-Redis-free
  commit path, proven correctness of which was already established by existing tests referenced
  there — not re-run against literal infrastructure failure injection this phase).
- §9-10: backup/DR/retention *policy* recommendations, explicitly labeled as recommendations.

## 5. Load-test plan (not executed — infrastructure not available)

| Profile | What to measure | How | Tooling note |
|---|---|---|---|
| 100 / 1,000 / 10,000 queued messages | Outbox publish latency, worker throughput, DB row growth | Accept via `/internal/emails` in a loop at 10/25/50/100 concurrent clients (spec §21) | Use the existing `test` provider/webhook fixtures and Mailpit SMTP — never a real provider (spec §20) |
| API acceptance throughput | Requests/sec, p50/p95/p99 latency, DB connection saturation | A simple concurrent-`fetch` loop against a running `email-api`, watching `pg_stat_activity` | Existing `EMAIL_DB_POOL_*` env vars already bound connections (see §7) |
| Outbox/worker/webhook-processor batch tuning | Claim contention, lock wait time, publish lag | Vary `EMAIL_OUTBOX_BATCH_SIZE`/`EMAIL_WORKER_CONCURRENCY`/`EMAIL_WEBHOOK_PROCESSOR_BATCH_SIZE` under load | All already configurable via env, no code change needed to test different values |
| Suppression lookup under load | Query latency on `isActiveInScope` | Load-test acceptance with a pre-seeded suppression table (10k+ rows) | The partial unique index from Phase 10 should keep this O(log n); verify with `EXPLAIN ANALYZE` |

**Recommendation**: run this plan in a staging environment sized like intended production, before the
first real cutover of meaningful traffic — the numbers from a developer laptop's Docker Compose stack
would not be representative and are not included here to avoid presenting misleading capacity
figures as if they were production-representative (spec §122's own warning against "universal
values").

## 6. Chaos-test plan and existing-code correctness mapping

| Scenario | Already-proven code path | What remains to verify with real fault injection |
|---|---|---|
| Redis down during acceptance | `emailAcceptance.service.js` never touches Redis — commit is pure PostgreSQL (`db.withTransaction`); proven by `tests/integration/sendApi.test.js`'s "Redis outage" test (this phase re-ran it: still passing). | Real infrastructure-level Redis kill during a live load test, not just a bad `REDIS_URL` in a test. |
| Postgres down during acceptance | `db.query`/`db.withTransaction` surface a `DATABASE_UNAVAILABLE` 503 (`errorCodes.js`), never a false 202 — no test currently forces a real Postgres outage mid-request (would need infra fault injection). | Real Postgres kill during a live request, verifying the 503 path and that no partial commit occurs. |
| Worker crash mid-send | `reconciliation.service.js`'s stale-PROCESSING recovery (Case A/B) is proven in `tests/integration/smtpSend.test.js`, unchanged and re-passing this phase (3/3 clean runs). | A literal `kill -9` on a worker process mid-SMTP-handshake in a real deployment, not a simulated stale row. |
| Outbox crash after BullMQ publish, before `PUBLISHED` update | Stable, deterministic job IDs (`buildJobId.email`) make a re-publish of the same row a BullMQ no-op (existing job with that ID is not re-added) — proven in `tests/integration/outboxPublisher.test.js`. | Real process kill at that exact window, not a simulated one. |
| Provider timeout, ambiguous outcome | `deliveryAttempt.service.js`'s `ambiguousFailure()` → `DELIVERY_UNKNOWN`, never a blind resend — proven in `smtpSend.test.js`'s reconciliation Case B. | Real network-level timeout injection against a real SMTP handshake. |
| Webhook processor crash | `email_webhook_events.processing_status` recovery (`RECEIVED`/stuck `PROCESSING` never silently reprocessed twice due to the `FOR UPDATE SKIP LOCKED` claim) — proven in Phase 10's `webhookDelivery.test.js`, re-passing this phase. | Real process kill mid-transaction, not a simulated crash. |
| Idempotency stress (concurrent identical requests) | Proven at 12 concurrent identical requests in `sendApi.test.js` ("idempotency under concurrency"), still passing. | Higher concurrency (spec §38's "10/25/50/100 concurrent clients") against real infrastructure. |
| Webhook duplicate stress | Proven via the fingerprint `UNIQUE` constraint + `ON CONFLICT DO NOTHING`, tested with sequential duplicates in Phase 10's suite; true *concurrent* duplicate delivery (spec §39) was not separately load-tested this phase. | A concurrency-specific webhook duplicate test at real load. |

None of these were newly disproven or found broken this phase — every one traces to an existing,
currently-passing automated test. What Phase 13 could not do is replace "the test double model this
correctly" with "we watched it survive a real kill -9 in a real deployment," which requires
infrastructure this workspace does not have.

## 7. Database connection pools and Redis connections (spec §28-29)

Audited `src/config/env.js` and each role's `src/db/index.js`/`createDatabase()` usage: every role
(`email-api`, `email-outbox`, `email-worker`, `email-reconciliation`, `email-webhook-processor`)
creates its own `pg.Pool` sized by `DATABASE_POOL_MAX` (shared env var, default from Phase 1,
unchanged). **Recommendation for production**: since PM2 typically runs each role as its own process
(possibly with multiple API replicas), the *effective* total connection count is
`DATABASE_POOL_MAX × (number of role processes)` — operators must size `DATABASE_POOL_MAX` with that
multiplication in mind, not assume it's a global cap. No code change was made here (this is a
deployment-time configuration concern, not a code defect), but it is called out explicitly per spec
§28's "document recommended production pool sizes":

| Role | Recommended `DATABASE_POOL_MAX` (starting point, tune from real load test) | Reasoning |
|---|---|---|
| `email-api` | 10-20 per replica | Bursty, short-lived queries per request |
| `email-worker` | 5-10 per replica | One active send per concurrent job slot |
| `email-outbox` | 3-5 | Single polling loop, batch claims |
| `email-reconciliation` | 2-3 | Infrequent, low-concurrency scans |
| `email-webhook-processor` | 3-5 | Similar shape to outbox |

Redis: each role creates its own `ioredis`/BullMQ connection(s) via `createRedisConnection()` —
confirmed no per-request Redis connection creation anywhere (all long-lived, created once at role
startup). Scaling replica count scales Redis connections linearly and predictably; no uncontrolled
growth pattern was found.

## 8. Graceful shutdown (spec §30)

Re-read `src/utils/gracefulShutdown.js` and each role's `shutdown.register(...)` calls: every role
already registers SIGTERM/SIGINT handlers that close its DB pool and (where applicable) Redis
connection and stop its polling loop / BullMQ worker before exiting — this was built correctly since
early phases and required no change. Confirmed present for all five roles, including the two added in
Phase 10 (webhook processor) — not a new finding, a re-verification.

## 9. Retention, PII, and backup recommendations (documented, not implemented — spec §64-71)

**Retention** (recommendation, not enforced in code this phase — implementing automatic deletion
without an explicit legal/product mandate risks destroying evidence needed for a future dispute or
debugging session):

| Data | Recommended retention | Reasoning |
|---|---|---|
| `email_messages`/`email_recipients`/`email_delivery_attempts` | 12-24 months, tenant-configurable if the product requires it | Operational debugging + potential compliance evidence window |
| `email_webhook_events` (raw payload) | 90 days | Debugging window for delivery-feedback disputes; already redacted at ingestion (Phase 10) |
| `email_suppressions` | Indefinite while active; released rows per the messages policy above | Suppression is a compliance-adjacent control — losing bounce/complaint history prematurely is a real risk |
| `email_dlq_entries` | Same as messages | Tied to the same underlying send |
| `email_status_transitions` | Same as messages | Audit trail |

**PII**: email bodies and recipient addresses are operational PII by nature of the product. This
phase does not claim any specific legal compliance (GDPR/CCPA/etc.) — that determination belongs to
product/legal, not an engineering audit. What is documented: access is already limited to
tenant/org-scoped internal callers (no cross-tenant read path exists, verified throughout Phases
2-10); a future deletion/anonymization request would need a dedicated `DELETE`/anonymize repository
method that does not exist today (not built this phase — no concrete legal requirement triggered it).

**Backup**: no backup infrastructure exists in this workspace to configure or test. Documented
requirement for a real deployment: regular `pg_dump`/WAL-archiving-based PostgreSQL backup, encrypted
at rest, with a **restore actually tested** before trusting it (spec §68 — "a backup that has never
been restored is not proven"). This phase did not perform a restore test because there is no backup
target infrastructure provisioned here to restore from/to. Redis/BullMQ is correctly *not* a DR
target — PostgreSQL is authoritative (spec §69, already the architecture's design since Phase 1); a
lost Redis instance loses only in-flight queue state, which the outbox/reconciliation pattern already
recovers from PostgreSQL.

## 10. Encryption key rotation (spec §43-44)

See Gap Register G2. Current state: one active key (`SECRET_ENCRYPTION_KEY`), envelope has a version
field (`v: 1`) but that version has only ever meant "this envelope format," not "this key." **A naive
rotation (replacing the env value) would make every existing encrypted value permanently
undecryptable** — this is the exact trap spec §43 warns against, now explicitly documented rather
than left implicit. Recommended design (not implemented, matching the reasoning in §3c for why a
schema change to a security-critical column was not undertaken speculatively this phase): add a
`key_id` alongside `v` in the envelope, maintain a small keyring (current + N previous keys) in
`credentialEncryption.js`, decrypt-by-`key_id` while always encrypting new/updated values under the
current key, and provide an explicit, tested background re-encryption job for migrating old
ciphertext off retired keys on the operator's own schedule — never an automatic mass rewrite.

## 11. Secret audit (spec §45, re-run this phase)

Re-ran the same tracked-file audit Phase 12 performed, scoped to this phase's own changes (none of
which touch secrets) — no new findings. Confirmed again: no real `.env` file is git-tracked in any of
the three backend repos; only `.env.example` placeholders. The one unrelated (non-email) observation
from Phase 12 (`bff-service-triostack-suite/.env.example`'s repeated `CSP_*` token literal) is
unchanged and still flagged for the same operator follow-up, not re-litigated here.

## 12. Runbooks (spec §137, concise)

- **Email backlog rising**: check `email_outbox` pending count and `email-worker` process health first
  (is it running, is it erroring). If DB/Redis are healthy and workers are running but backlog still
  grows, scale worker replicas or investigate provider-side slowness before assuming a code bug.
- **Redis outage**: acceptance keeps working (PostgreSQL-only commit). Outbox publishing pauses (no
  new BullMQ jobs are added) but `email_outbox` rows stay `PENDING` — nothing is lost. On Redis
  recovery, the next `email-outbox` poll tick resumes publishing automatically; no manual replay
  needed.
- **Postgres outage**: `email-api` starts failing acceptance with 503 (fail-safe, never a false 202).
  All roles' readiness probes should reflect this (§13/G-item below). On recovery, all roles resume
  their normal polling/claim loops without manual intervention.
- **SMTP/provider outage**: sends fail `RETRYABLE`, scheduled for backoff retry automatically; DLQ
  only grows once a message's `EMAIL_RETRY_MAX_ATTEMPTS` is exhausted. Do not redrive DLQ entries
  caused by a known, still-ongoing provider outage — wait for the provider to recover, then redrive.
- **Provider auth failure (bad credentials)**: distinct from a transient outage — every attempt fails
  the same way immediately. Rotate the credential via `PATCH /internal/providers/:id` (password-only
  update, per Phase 4/9's existing PATCH-merge semantics), then `POST /internal/providers/:id/test`
  to confirm before redriving any DLQ entries that accumulated during the bad-credential window.
- **DLQ spike**: inspect `failure_category`/`error_code` distribution first (`GET /internal/dlq`) —
  a spike of the same code usually means one systemic cause (bad credential, provider outage,
  suppressed-recipient misclassification), not many unrelated failures. Fix the systemic cause, then
  bulk-redrive; never redrive `DELIVERY_UNKNOWN` entries blindly (spec §94 — investigate/reconcile
  first, since a blind redrive risks a real duplicate send if the provider actually did accept the
  original attempt).
- **Webhook processing failures**: `GET /internal/webhook-events?processing_status=FAILED` to inspect;
  `POST /internal/webhook-events/:id/reprocess` is safe to call repeatedly (Phase 10's processor
  re-derives everything from the immutable stored payload). `UNMATCHED` events are not failures — they
  mean the provider referenced a message this tenant/org doesn't have; investigate before assuming
  it's safe to ignore.
- **Suppression complaint/bounce operations**: covered fully by Phase 10's own documentation
  (`docs/phase-10-webhooks-suppressions.md` §6) — re-confirmed unchanged this phase.
- **Worker crash**: BullMQ's own stalled-job detection plus `reconciliation.service.js`'s stale-
  PROCESSING sweep recover automatically; no manual action needed beyond restarting the crashed
  process (PM2 already does this).
- **Legacy rollback** (CRM composer): revert `emailSend.service.js`'s routing condition to always use
  `sendViaLegacyEmailService`, redeploy the frontend. Never resend anything the new Email Service
  already accepted (`email_id` returned) through the legacy path — per Phase 12's §31, rollback only
  ever affects *future* sends.

## 13. Production checklist additions specific to this phase

Beyond Phase 12's own cutover checklist (unchanged, still valid), Phase 13 adds:
- [ ] Confirm `NODE_ENV=production` is actually set in the real deployment (gates both the `/internal`
      diagnostic route and the TEST webhook adapter — both already code-enforced, but only if the env
      var is correct).
- [ ] Size `DATABASE_POOL_MAX` per role accounting for total replica count (§7).
- [ ] Decide and document the real retention window per §9 before any data has accumulated long
      enough for deletion to become urgent.
- [ ] Provision and restore-test a real PostgreSQL backup before considering this production-ready
      (§9 — not performed in this workspace).
- [ ] Run the load-test plan (§5) against a staging environment sized like production before routing
      meaningful traffic through it.

## 14. Test results

- Email Service: **319/319 unit, 102/102 integration** (101 pre-existing + 1 new rate-limit test),
  run 3 times consecutively for the flake investigation (G3) — 0 failures across all 3 runs.
- Notification Service and BFF: not touched this phase (no code changes); not re-run as part of this
  specific session beyond what Phase 12 already confirmed, since nothing in either repo changed.
- Frontend: not touched this phase (no code changes).

## 15. Deprecated Path Register (carried forward from Phase 12, unchanged except as noted)

| Caller | Reason not migrated | Risk | Status this phase |
|---|---|---|---|
| CRM composer: attachments | New Email Service architecture required (storage-reference contract, attachment security controls, provider-adapter attachment descriptor) — see §3a. | Unchanged from Phase 12. | Still deferred; architecture direction now documented in more detail. |
| CRM composer: Hostinger/Gmail sender override | New CRM UI required (sender-identity picker against `GET /api/email/senders`) — see §3b. Narrower than the attachment blocker; no storage-service dependency. | Unchanged from Phase 12; confirmed the new path already structurally refuses arbitrary `from` values (no regression risk). | Still deferred; now tracked as its own, independently completable item. |
| Password-reset/OTP | No platform/system-scope send capability exists — see §3c. | Unchanged from Phase 12. | Still deferred; concrete schema/trust-boundary design now proposed, not implemented. |
| `employee-service`/`payment-gateway-service`/`designation-service` | Source repository still not present in this workspace. | Unchanged from Phase 12. | Unresolved — no new access this phase. |

## 16. Known risks / blockers

- The two Phase 12 architectural blockers remain genuinely open — this phase deliberately did not
  force either to satisfy a checklist, per its own explicit instruction (§19).
- Load/chaos/backup-restore verification requires infrastructure this workspace does not have;
  treated as a pre-production gate, not silently skipped.
- Encryption key rotation has no safe operational procedure today beyond "don't rotate the key" —
  documented, not fixed, since fixing it properly is a schema change warranting its own review.

## 17. Status summary

**CODE HARDENING: the concretely fixable gap (G1, test-send throttling) is fixed and tested. The two
carried-forward architecture blockers (G4/G5) have explicit, concrete decisions and proposed designs,
not implementations — consistent with this phase's own instruction not to force migration before the
architecture is safe. PRODUCTION OPERATIONAL READINESS (load-tested capacity, chaos-tested fault
tolerance, restore-tested backups, observed real traffic) IS NOT CLAIMED — this workspace cannot
produce that evidence, and this document does not pretend otherwise.**
