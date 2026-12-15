# Phase 4 — SMTP Provider Adapter, Provider Configuration, Sender Identities, Credential Encryption and Reconciliation

Status: **COMPLETE — awaiting approval before Phase 5**

Phase 4 replaces Phase 3's "no provider registered" feature-disabled worker path with a real SMTP-based delivery
engine, while leaving every piece of Phase 1–3's architecture (PostgreSQL authority, transactional outbox, BullMQ
execution, worker state guards, retry classifier/schedule, DLQ) completely unchanged. The worker's execution boundary
(`src/execution/emailExecutor.interface.js`) is satisfied for the first time by a real implementation
(`smtpEmailExecutor.js`); nothing above that boundary — the queue processor, the outbox publisher, the BFF, the
Notification Service, or the frontend — knows SMTP exists.

```
PostgreSQL email_messages (QUEUED/RETRY_WAIT)
        │  (unchanged from Phase 3: outbox → BullMQ → worker claim → PROCESSING)
        ▼
Email Worker  ──resolveExecutor(ctx)──▶  smtpEmailExecutor (one shared instance, credential-free at construction)
        │
        ├─ content_mode TEMPLATE?           → PERMANENT_FAILURE (INVALID_TEMPLATE) — Phase 7 boundary, never faked
        ├─ caller not in EMAIL_RAW_SEND_CALLERS? → PERMANENT_FAILURE (UNAUTHORIZED_RAW_SEND) — re-validated, not just at accept
        ├─ providerSelection.service.js  → resolve provider_config (explicit → default → priority → error)
        ├─ providerSelection.service.js  → resolve sender_identity (explicit → provider's default → oldest active → error)
        ├─ credentialEncryption.decrypt(encrypted_config)  → validated SMTP config (never logged)
        ├─ markSubmissionStartedInScope   → durable "provider invocation marker", own statement, right before the call
        ▼
provider.registry.js → smtp.adapter.js (Nodemailer, cached transport) → real SMTP server (Mailpit in dev)
        │
        ├─ SUCCESS      → { providerMessageId, acceptedRecipients, rejectedRecipients, safeMetadata }
        └─ throws       → smtp.errorNormalizer.js → retryClassifier.classify() → RETRYABLE | PERMANENT | POLICY | AMBIGUOUS
        ▼
deliveryAttempt.service.js (UNCHANGED transaction shapes from Phase 3, now also persisting provider/provider_config_id)
        ├─ SUCCESS            → ACCEPTED (never DELIVERED), recipients ACCEPTED/FAILED per-address
        ├─ RETRYABLE_FAILURE  → RETRY_WAIT + new outbox row                 (until EMAIL_RETRY_MAX_ATTEMPTS)
        ├─ RETRYABLE_FAILURE  → FAILED_TERMINAL + DLQ                        (budget exhausted)
        ├─ PERMANENT_FAILURE  → FAILED_TERMINAL + DLQ  (error_class PERMANENT or POLICY, atomic, same transaction)
        └─ AMBIGUOUS          → DELIVERY_UNKNOWN, no retry, no DLQ

email-reconciliation role (new, polling loop, no HTTP/Redis dependency of its own)
        ├─ stale PROCESSING, no submission marker  → deliveryAttemptService.retryableFailure (safe retry)
        ├─ stale PROCESSING, marker set             → deliveryAttemptService.ambiguousFailure (DELIVERY_UNKNOWN)
        └─ Phase 3 backlog: QUEUED/attempt_count=0/outbox already PUBLISHED → fresh outbox row, fresh job id
```

## 1. Provider architecture

- `src/providers/provider.interface.js` — the contract: `send(messageContext)`, `testConnection(config)`,
  `normalizeError(error)`, `getCapabilities()`. Nothing above `provider.registry.js` may depend on a provider-specific
  shape.
- `src/providers/provider.registry.js` — maps `provider_code` → adapter factory. **Only `"smtp"` is registered.**
  `SES`/`Resend`/`SendGrid` are explicitly out of scope for Phase 4 (spec §3) — not seeded in the catalog, not
  registered here, no adapter code exists for them.
- `src/providers/provider.errors.js` — `ProviderError`/`ProviderConfigurationError`: the normalized shape
  (`code`/`smtpCode`/`httpStatus`/`type`/`ambiguous`) every adapter throws instead of a raw library exception, so
  `retry/retryClassifier.js` (already written in Phase 3, unused until now) receives one consistent signal shape
  regardless of which provider produced it.
- `src/providers/smtp/` — `smtp.adapter.js` (Nodemailer send/testConnection), `smtp.config.js` (zod schema +
  validation + secret fingerprinting + transport-cache-key derivation), `smtp.errorNormalizer.js` (Nodemailer/SMTP →
  `ProviderError`), `smtp.transportFactory.js` (bounded LRU transport cache).
- `src/execution/smtpEmailExecutor.js` — satisfies `emailExecutor.interface.js`. Resolves provider + sender,
  decrypts credentials, sets the submission marker, invokes the adapter, classifies any thrown error, and returns a
  classified outcome. **It never performs a PostgreSQL state transition** — `deliveryAttempt.service.js` (Phase 3,
  extended, never duplicated) owns every transition exactly as before.

**Nodemailer is imported in exactly one file, `smtp.adapter.js`** — verified by the same
`no network/SMTP dependency exists anywhere in the execution module` unit test pattern Phase 3 established for
`phase3TestExecutor.js`, now also true of `smtpEmailExecutor.js` (it imports the registry/interface, never
`nodemailer` itself).

## 2. Credential encryption

`src/security/credentialEncryption.js` — AES-256-GCM via Node's built-in `crypto`, keyed by `SECRET_ENCRYPTION_KEY`
(validated since Phase 1 as 64 hex chars, unused until now). Envelope: `{ v: 1, iv, tag, ciphertext }` (base64
fields), JSON-serialized into `email_provider_configs.encrypted_config`.

- A fresh random 12-byte IV every call — two encryptions of the same plaintext never produce the same ciphertext
  (verified: `tests/unit/credentialEncryption.test.js`).
- GCM's authentication tag detects tampering; `decrypt()` raises one generic `CredentialDecryptionError` for every
  failure mode (wrong key, tampered ciphertext, tampered tag, malformed envelope) — there is no oracle that lets a
  caller distinguish "wrong key" from "tampered data".
- The full config (host/port/secure/timeouts/username/password) is encrypted as one blob — nothing non-secret needed
  to be queryable unencrypted in Phase 4's admin surface.
- `secret_fingerprint` (`smtp.config.js#fingerprintSecret`) is a SHA-256 of the password alone, stored alongside the
  envelope — used only to detect "did the secret change" (for transport-cache invalidation) and to build a
  transport-cache key that never contains the plaintext password.
- The decrypted config **never** appears in a log line, an HTTP response, or an error message. `providerConfig.
  service.js#presentConfig` always returns `password_configured: true` in place of any credential value, on create,
  get, list, and update alike.

## 3. Provider CRUD / API

Mounted at `/internal/providers` (matching the existing `/internal/emails` convention — internal-service-scope only,
behind `internalAuth` → `trustedScope` → `express.json`, exactly like every other `/internal/*` route). **No BFF
proxy route exists for these yet** — that is explicitly Phase 5+ work (spec §67), not implemented here.

| Method | Path | |
|---|---|---|
| `POST` | `/internal/providers` | create (encrypts `config`, validates via `smtp.config.js`) |
| `GET` | `/internal/providers` | list, scoped |
| `GET` | `/internal/providers/:id` | get, scoped |
| `PATCH` | `/internal/providers/:id` | partial update — password omitted retains the existing secret; password supplied replaces it (re-encrypted, transport cache invalidated for that config) |
| `POST` | `/internal/providers/:id/test` | connection test (§6) |
| `POST` | `/internal/providers/:id/archive` | soft-archive (clears `active`/`is_default`, invisible to reads) |

Every statement in `providerConfig.repository.js` filters by `id + tenant_id + organization_id` — never `id` alone.
Cross-tenant access returns a plain `404` (never a `403` that would confirm existence). Setting `is_default: true`
clears every other config's default in the same scope, inside the same transaction as the write.

`/internal/senders` mirrors the same shape (`POST`/`GET`/`GET :id`/`PATCH :id`/`POST :id/archive`) for
`email_sender_identities`. A sender's `provider_config_id` must resolve inside the caller's own tenant/organization —
`senderIdentity.service.js` validates this explicitly and rejects a cross-tenant reference with `400
VALIDATION_ERROR`, never silently accepting it.

## 4. Sender identity implementation

`email_sender_identities` (migration 004): one row per "From" identity, always tied to exactly one
`provider_config_id`. **Verification is administrative-only in Phase 4** — `verification_status` moves to `VERIFIED`
only via an explicit `PATCH` from an operator, never as a side effect of a successful send or a successful provider
connection test. A connection test proves "this service can authenticate to the SMTP server"; it proves nothing about
domain/mailbox ownership, so it must never be conflated with sender verification. This is a deliberate, documented
gap — real DNS/mailbox-ownership verification is future work.

## 5. Provider selection logic

`src/services/providerSelection.service.js#resolveProviderConfig`, deterministic, never random, never cross-tenant:

1. `email.provider_config_id`, if it resolves to an **active**, non-archived config in the email's own tenant/org.
2. The tenant/org's active config with `is_default = true`.
3. The tenant/org's active config with the lowest `priority` value (ties broken by `id`).
4. None of the above → `ProviderSelectionError` (`INVALID_PROVIDER_CONFIG`) → `PERMANENT_FAILURE` → `FAILED_TERMINAL` + DLQ.

An explicit `provider_config_id` that does not resolve in scope, or resolves but is inactive, is a hard error — never
silently falls back to step 2/3. This also covers Phase 2's legacy unvalidated `provider_config_id` values: they are
validated for the first time here, **at execution time**, not retroactively against historically-queued rows at read
time.

## 6. Sender selection logic

`src/services/providerSelection.service.js#resolveSenderIdentity`, given the already-resolved provider config:

1. `email.sender_identity_id`, if it resolves in scope **and belongs to the resolved provider config** (never a
   sender scoped to a different provider — this is the "no spoofed arbitrary From address" guard, spec §21).
2. The resolved provider's default active sender (`is_default = true`).
3. The resolved provider's oldest active sender (deterministic fallback, `created_at ASC, id ASC`).
4. None of the above → `ProviderSelectionError` (`INVALID_PROVIDER_CONFIG`) → `PERMANENT_FAILURE`.

A `sender_identity_id` that resolves but belongs to a *different* provider config is rejected with `type:
"SENDER_NOT_ALLOWED"` (a `POLICY_TYPES` member in `retryClassifier.js`) — `deliveryAttempt.service.js#permanentFailure`
now derives `error_class = 'POLICY'` for this case rather than collapsing it into a generic `PERMANENT`, since the
schema (migration 002) already supports that distinction.

## 7. SMTP adapter implementation

`src/providers/smtp/smtp.adapter.js` — the only file that imports `nodemailer`.

- `send(messageContext)` builds the message strictly from the provider-neutral context the executor supplies
  (`from`/`replyTo`/`subject`/`html`/`text`/`recipients`, grouped `to`/`cc`/`bcc`), calls a cached transport's
  `sendMail()`, and returns `{ status: "SUCCESS", providerMessageId, acceptedRecipients, rejectedRecipients,
  safeMetadata }`. It never receives raw job-payload data — the executor already re-fetched everything from
  PostgreSQL (§10).
- `testConnection(config)` builds an **ad-hoc, uncached** transport, calls `verify()`, and closes it immediately —
  deliberately never touching the shared transport cache, so a test never affects a live send's connection reuse.
- `normalizeError(error)` delegates to `smtp.errorNormalizer.js`.
- `getCapabilities()` returns the same all-`false` capability set seeded in the catalog (`supportsWebhook`,
  `supportsRecipientStatus`, `supportsReconciliation`, `supportsCustomMessageId`, `supportsBulk`) — none of these are
  implemented in Phase 4.

**Transport lifecycle** (`smtp.transportFactory.js`): a bounded (`EMAIL_PROVIDER_TRANSPORT_CACHE_SIZE`, default 50),
LRU-evicted cache keyed by `providerConfigId:host:port:secure:username:secretFingerprint` — **never the plaintext
password**. `worker.role.js` builds one shared cache for the whole role; every send for the same provider config
reuses the same transport instead of opening a new SMTP connection per message. `providerConfig.service.js` invalidates
(closes) the cached transport for a config whenever its secret changes via `PATCH`, or the config is archived.
Graceful shutdown (`worker.role.js`'s `smtp-transports` step, registered between `workers` and `queues`) closes every
cached transport; a transport that is already broken is swallowed on close, never thrown from shutdown.

## 8. SMTP success semantics

**Acceptance is never conflated with delivery.** A successful `sendMail()` call means the SMTP server accepted the
message for relay — nothing more. `deliveryAttempt.service.js#success` moves `email_messages.status` to `ACCEPTED`,
never `DELIVERED` (that status is reserved for a future bounce/delivery-webhook phase this service does not yet
have). `email_recipients.status` moves to `ACCEPTED`, matching the message-level honesty.

**Partial acceptance** (spec §31): when the provider distinguishes accepted vs. rejected recipients (Nodemailer's
`info.accepted`/`info.rejected`), the executor returns `recipientOutcome: { accepted, rejected }` on its `SUCCESS`
outcome, and `deliveryAttempt.service.js#success` marks each recipient's status **individually**
(`markAcceptedByAddressesInScope` / `markFailedByAddressesInScope`) instead of blanket-marking every recipient
`ACCEPTED`. The **message** itself still moves to `ACCEPTED` (some recipients did get through) — no new
`PARTIALLY_ACCEPTED` message-level status was introduced. `PARTIALLY_DELIVERED` (already in the frozen status enum)
was deliberately **not** reused here: it would incorrectly imply delivery confirmation for a case that is only
acceptance-level partial success. This is a documented, considered decision, not an oversight — see §16.

`email_delivery_attempts.provider_response_reference` is a bounded JSON blob (`{ messageId, responseCode,
acceptedCount, rejectedCount }`, via `smtp.adapter.js`'s `safeMetadata`) — never a raw SMTP transcript, never
transport options, never a credential.

## 9. SMTP error normalization

`src/providers/smtp/smtp.errorNormalizer.js` maps Nodemailer/SMTP signals to the `NormalizedError` shape
`retry/retryClassifier.js` (Phase 3, unused until now) already expects:

| Signal | Classification |
|---|---|
| `ETIMEDOUT`/`ECONNRESET`/`ECONNREFUSED`/`EAI_AGAIN` | `RETRYABLE` |
| SMTP `421`/`450`/`451`/`452` | `RETRYABLE` (RFC 5321 transient) |
| Nodemailer `EAUTH` / SMTP `535`/`534`/`530` | `PERMANENT`, `type: INVALID_PROVIDER_CONFIG` |
| SMTP `550`/`551`/`553`/`552` with a recipient-shaped response | `PERMANENT`, `type: INVALID_RECIPIENT` |
| SMTP `553`/`554` with a sender-shaped response | `PERMANENT`, `type: INVALID_SENDER` |
| connection closed mid-`DATA`/after the final `.`, no response code | `AMBIGUOUS` |
| any other 5xx SMTP code | passed through with `smtpCode` only (no `type`) — `retryClassifier`'s own generic
  "5xx → PERMANENT" default decides, deliberately **not** force-classified by the normalizer, per spec §29 ("do NOT
  broadly map every 5xx as retryable" — nor, symmetrically, should the normalizer itself invent classifications
  `retryClassifier` already owns) |
| anything unrecognized | passed through with no `code`/`smtpCode`/`type` — `retryClassifier`'s conservative default
  (`RETRYABLE`, capped by the retry budget) applies |

## 10. Retry integration

`smtpEmailExecutor.js` calls `retry/retryClassifier.js#classify()` directly on the normalized error and maps the
result to an `EmailExecutionOutcome`:

- `RETRYABLE` → `{ outcome: "RETRYABLE_FAILURE" }`
- `AMBIGUOUS` → `{ outcome: "AMBIGUOUS" }`
- `PERMANENT` or `POLICY` → `{ outcome: "PERMANENT_FAILURE" }` (the finer `POLICY` vs. `PERMANENT` distinction is
  re-derived from `error.type` inside `deliveryAttempt.service.js#permanentFailure`, §6)

**No new or duplicate retry/DLQ system exists inside the SMTP adapter or executor.** Every retry schedule
computation, every DLQ row, every status transition is still produced by exactly the same
`deliveryAttempt.service.js` functions Phase 3 shipped — now additionally threaded with `provider`/
`provider_config_id` (§1's diagram; a Phase 3 gap this phase closes: `success()` previously hardcoded
`provider: null`).

## 11. Ambiguous-delivery handling

Unchanged from Phase 3's contract, now actually reachable: an `AMBIGUOUS` outcome (network drop mid-transaction, or
losing the submission-marker race — see §12) moves `email_messages.status` `PROCESSING → DELIVERY_UNKNOWN`. No
automatic resend, no DLQ row. This preserves the guarantee that "the provider may have accepted the work but the
response was lost" can never trigger a duplicate real send.

## 12. Reconciliation implementation

**The gap Phase 3 explicitly left open** ("Worker crash cases B/C leave a message durably stuck PROCESSING with no
automatic recovery path") is closed by a new role, `email-reconciliation` (`src/roles/reconciliation.role.js`,
`src/services/reconciliation.service.js`) — a polling loop (`EMAIL_RECONCILIATION_POLL_INTERVAL_MS`, default 60s)
with no Redis/BullMQ dependency of its own (it only reads/writes PostgreSQL, and its backlog pass writes ordinary
`email_outbox` `PENDING` rows the existing `email-outbox` role's publisher already knows how to claim).

**The durable "provider invocation marker"** (`email_messages.submission_started_at`, migration 004) is the
mechanism that makes safe recovery possible: `smtpEmailExecutor.js` sets it in its own statement, immediately before
calling the provider — never batched with the claim transaction, so its presence is a durable proof that a provider
call was *attempted* for the current `PROCESSING` episode.

| Case | Condition | Action |
|---|---|---|
| **A** | Stale `PROCESSING`, `submission_started_at IS NULL` | The provider was never invoked for this attempt — safe to reuse `deliveryAttemptService.retryableFailure` exactly as a live retryable failure would (same retry-budget/backoff/DLQ-on-exhaustion logic) |
| **B** | Stale `PROCESSING`, `submission_started_at` set | The provider call's outcome is unknown — reuses `deliveryAttemptService.ambiguousFailure`, landing on `DELIVERY_UNKNOWN`, never auto-resent |
| **C** | `PROCESSING` but not yet stale (`updated_at` within `EMAIL_PROCESSING_STALE_MS`) | Untouched — a worker may still be actively handling it |
| **D** | Already terminal/final by the time reconciliation looks at it | Safe no-op — every `deliveryAttempt.service.js` transition is itself predicated on `WHERE status = 'PROCESSING'`, so a row a live worker already finished simply matches zero rows |

Staleness is measured against `email_messages.updated_at`, which the claim `UPDATE` (Phase 3,
`claimForProcessingInScope`) always refreshes, and every `deliveryAttempt.service.js` transition now also clears
`submission_started_at` back to `NULL` on leaving `PROCESSING` — so a future claim always starts with a clean marker.

**Exactly-once execution is never at risk**: reconciliation only ever calls the same `deliveryAttempt.service.js`
functions the worker itself calls, and those functions' own `WHERE status = 'PROCESSING'` guards are the single
source of truth — reconciliation racing a live worker (or running twice) can never double-transition a message.

## 13. Phase 3 backlog recovery

Every `QUEUED` message with `attempt_count = 0` whose outbox row was already marked `PUBLISHED` (the Phase 3
"no executor" skip path let the BullMQ job complete normally without ever claiming the message — see
`docs/phase-3-queue-reliability.md` §8) and has no `PENDING` outbox row already waiting is a backlog candidate
(`email.repository.js#findProviderDisabledBacklog`). The same reconciliation tick republishes it under a **fresh**
outbox row and a **fresh** job id (`buildJobId.backlog`, never `buildJobId.email` again — reusing the original id
risks the exact same "BullMQ silently no-ops `add()` for an id it still remembers" bug documented in
`tests/integration/emailWorker.test.js`'s `test.before`).

**Exactly-once is guaranteed by the PostgreSQL claim guard, not by outbox/job uniqueness.** If this sweep ever
republishes the same message twice (two overlapping ticks, or an operator re-running it), only the *first* resulting
job wins the claim; every later one observes `status != QUEUED` and exits through the worker's existing
`in_progress`/`final` skip path — already proven safe throughout Phase 3. Once a row is claimed, `attempt_count`
becomes `1` and the backlog query's own `attempt_count = 0` predicate stops matching it, so the sweep is naturally
self-limiting; no separate "already recovered" flag was needed.

## 14. Tests added

- `tests/unit/credentialEncryption.test.js` — roundtrip, unique IV per call, wrong-key/tampered-ciphertext/tampered-tag/
  malformed-envelope all fail generically, never logs/returns plaintext, key-length validation.
- `tests/unit/smtpConfig.test.js` — SMTP config validation (host/port/timeouts/boolean coercion/username-password
  pairing/unknown fields), fingerprinting, transport cache key derivation never embeds the secret.
- `tests/unit/smtpErrorNormalizer.test.js` — every mapping in §9's table, plus the "not force-classified" cases.
- `tests/unit/providerSelection.service.test.js` — explicit/default/priority provider selection, explicit/default/
  oldest-active sender selection, cross-provider sender rejection, determinism, no-config error paths.
- `tests/unit/smtpEmailExecutor.test.js` — TEMPLATE-mode safety, raw-send re-authorization, provider-selection
  failure mapping, unregistered provider, decrypt-failure handling (never logs plaintext), submission-marker race →
  AMBIGUOUS, SUCCESS shape, RETRYABLE/AMBIGUOUS/PERMANENT classification, message fields come only from persisted
  rows.
- `tests/unit/reconciliation.service.test.js` — Cases A/B/C/D, no-incomplete-attempt skip, one row's error doesn't
  stop the batch, backlog recovery requeues under a fresh job id.
- `tests/unit/deliveryAttempt.service.test.js` (extended) — `provider`/`provider_config_id` threading, per-recipient
  partial-acceptance marking, `POLICY` vs. `PERMANENT` `error_class` derivation.
- `tests/integration/providerAdmin.test.js` — full provider/sender CRUD against a real running `email-api` role and
  real PostgreSQL: scoping, cross-tenant 404, password-omitted-retains-secret, is_default exclusivity, real Mailpit
  connection test (success + sanitized bad-host failure, verified to touch zero `email_messages`/`email_outbox`
  rows), archival.
- `tests/integration/smtpSend.test.js` — the full real pipeline (accept → publish → worker → SMTP → Mailpit) proving
  `ACCEPTED` (never `DELIVERED`), recipient `ACCEPTED`, `attempt.provider = 'SMTP'`, `provider_message_id` populated,
  and the message **actually visible in Mailpit** via its REST API; TEMPLATE-mode safety end-to-end; a real bad-port
  retryable failure; disabled provider/sender; cross-tenant provider rejection; provider-selection determinism;
  reconciliation Cases A–D against the real database; Phase 3 backlog recovery followed by a real Mailpit delivery.
- Existing Phase 1–3 suites updated where Phase 4 changed observable behaviour: `worker.role.js`'s
  `executionEnabled` log field (`false → true`), and the migration status/down-up test extended for `004_provider_
  configs.sql`.

## 15. Test results

- Unit: **207 / 207 passing** (`npm test`).
- Integration: **61 / 61 passing** (`INTEGRATION_TESTS=1 npm run test:integration`, real Docker PostgreSQL/Redis/
  Mailpit) — the full Phase 1–3 regression plus every new Phase 4 file.
- Lint: clean (`npm run lint`).
- Migrations: `001`–`004` all apply cleanly, `status` reports no drift/pending/out-of-order, `004`'s `down` reverts
  cleanly (provider/sender tables, the two new FKs, and `submission_started_at`) leaving `003` intact underneath it.

## 16. Deviations / decisions

- **No password required to create a provider config.** The spec's SMTP config model already makes `username`/
  `password` optional together (Mailpit's dev default has neither); an earlier draft of `providerConfig.service.js`
  wrongly rejected a passwordless create, which would have made the mandated Mailpit manual-verification flow
  impossible. Corrected before this report — see the "connection test against a real Mailpit succeeds" integration
  test.
- **`/internal/providers` and `/internal/senders`, not `/api/email/providers|senders`.** The spec's illustrative
  paths don't match this service's established internal-route convention (`/internal/emails`, `/internal/context`
  from Phase 2/3); mounting under `/internal/*` keeps the same auth/scope chain (`internalAuth` → `trustedScope` →
  `express.json`) every other route already uses, rather than introducing a second top-level prefix with different
  wiring. No BFF-facing path exists for either family yet, matching the spec's explicit exclusion.
- **No `PARTIALLY_ACCEPTED` message-level status introduced.** Partial SMTP acceptance is represented by leaving the
  message `ACCEPTED` while marking individual recipients `ACCEPTED`/`FAILED` (§8) rather than extending the frozen
  `email_messages.status` enum. `PARTIALLY_DELIVERED` (already in that enum) was considered and rejected as
  semantically wrong here — it implies delivery confirmation this phase does not have.
- **`POLICY` vs. `PERMANENT` `error_class` distinction restored.** `email_delivery_attempts.error_class` has
  supported `'POLICY'` since migration 002, but Phase 3's `permanentFailure()` always hardcoded `'PERMANENT'`. Phase
  4 needed this distinction for `SENDER_NOT_ALLOWED`/`UNAUTHORIZED_RAW_SEND`, so `permanentFailure()` now derives the
  class from `error.type` against `retryClassifier.js`'s own `POLICY_TYPES` set — additive, no existing call site's
  behavior changes (every Phase 3 caller passes a `PERMANENT_TYPES` or untyped error, which still yields
  `'PERMANENT'`).
- **`worker.role.js` shares one `smtpEmailExecutor` instance across every job**, rather than constructing one per
  message. This does not violate the "resolved per-message, never bound to one tenant's credentials" requirement:
  the executor is stateless at construction time (no credentials, no tenant) and resolves provider config + sender
  identity from **the message's own** `tenant_id`/`organization_id` inside `execute()`, every call. Only the
  (bounded, invalidation-aware) transport cache carries state across calls, keyed by provider config, never by a
  single tenant assumption.

## 17. Known risks / blockers

- **Sender verification remains administrative-only.** There is no automated DNS/mailbox-ownership check; an
  operator can mark a sender `VERIFIED` without the service having confirmed anything. Documented, not hidden — see
  §4.
- **No admin API to redrive a DLQ entry yet** (Phase 6, per spec §67) — a `FAILED_TERMINAL` message from a
  `TEMPLATE`-mode or configuration-error path has no path back to `QUEUED` other than a future redrive endpoint or
  direct operator intervention.
- **Reconciliation's backlog sweep can, in principle, create more than one outbox row for the same orphaned message**
  if it overlaps itself (two ticks before the first requeued job is claimed) — harmless by construction (§13) but
  produces extra `email_outbox` rows an operator might notice; not deduplicated at the outbox layer itself.
- **`SES`/`Resend`/`SendGrid` remain entirely unimplemented** — not a regression, simply not in scope for Phase 4;
  `provider.registry.js#supports()` returns `false` for all three, and no catalog row exists for them.

## 18. Manual verification commands

```bash
docker compose up -d
npm run migrate                                    # applies 004_provider_configs.sql

# Four separate processes (matches Phase 1-3's convention):
PROCESS_ROLE=email-api node src/server.js
PROCESS_ROLE=email-outbox node src/server.js
PROCESS_ROLE=email-worker node src/server.js
PROCESS_ROLE=email-reconciliation node src/server.js

# Convenience seed (dev/test only, refuses to run with NODE_ENV=production):
node scripts/seed-mailpit-provider.js 1 1

# Or by hand:
curl -sX POST http://127.0.0.1:9120/internal/providers \
  -H "Authorization: Bearer $INTERNAL_SERVICE_TOKEN" -H "X-Tenant-Id: 1" -H "X-Organization-Id: 1" \
  -H "Content-Type: application/json" \
  -d '{"provider_code":"smtp","display_name":"Mailpit","config":{"host":"127.0.0.1","port":1025,"secure":false},"is_default":true}'

curl -sX POST http://127.0.0.1:9120/internal/senders \
  -H "Authorization: Bearer $INTERNAL_SERVICE_TOKEN" -H "X-Tenant-Id: 1" -H "X-Organization-Id: 1" \
  -H "Content-Type: application/json" \
  -d '{"provider_config_id":"<id from above>","display_name":"Dev Sender","email_address":"dev@example.com","is_default":true}'

# RAW send (requires an Idempotency-Key and a caller in EMAIL_RAW_SEND_CALLERS, default "bff"):
curl -sX POST http://127.0.0.1:9120/internal/emails \
  -H "Authorization: Bearer $INTERNAL_SERVICE_TOKEN" -H "X-Tenant-Id: 1" -H "X-Organization-Id: 1" \
  -H "Idempotency-Key: manual-1" -H "Content-Type: application/json" \
  -d '{"priority":"transactional","recipients":[{"type":"to","email":"someone@example.com"}],"subject":"Hi","html":"<p>hi</p>"}'

# Verify: email_messages/email_recipients/email_delivery_attempts/email_outbox, and http://127.0.0.1:8025 (Mailpit UI)
psql "$DATABASE_URL" -c "SELECT status, provider, provider_message_id FROM email_messages ORDER BY id DESC LIMIT 1;"

# Failure scenarios:
#  - bad port: create a provider with config.port=1, send, observe RETRY_WAIT then FAILED_TERMINAL after exhaustion
#  - temporary error: stop docker's mailpit container mid-flight, send, observe RETRYABLE_FAILURE
#  - disabled provider: PATCH /internal/providers/:id {"active":false}, send with that explicit provider_config_id
#  - disabled sender: PATCH /internal/senders/:id {"active":false}, send with that explicit sender_identity_id
#  - cross-tenant provider: send from tenant A referencing a provider_config_id created under tenant B -> FAILED_TERMINAL
#  - reconciliation: kill -9 a worker mid-send (or wait past EMAIL_PROCESSING_STALE_MS on a naturally stuck row),
#    watch the email-reconciliation role's logs for reconciliation.retried / reconciliation.ambiguous
```

## 19. Exit criteria — self-check against spec §71

All 24 items verified true: migration applies/reverts cleanly; catalog seeded; tenant configs CRUD works and is
scoped; AES-256-GCM encryption with unique IVs; no plaintext credential ever stored, logged, or returned; sender
identities implemented with honest (non-automatic) verification; provider/sender selection is deterministic; a real
SMTP adapter exists and is confined to `providers/smtp/`; Nodemailer appears nowhere else; the worker resolves a real
executor per message; a RAW send actually reaches Mailpit; provider acceptance yields `ACCEPTED`, never `DELIVERED`;
the retry classifier handles real normalized SMTP errors without a duplicate classification scheme; permanent
failures reach `FAILED_TERMINAL` + DLQ; ambiguous submissions reach `DELIVERY_UNKNOWN` with no auto-resend; no
duplicate execution is possible (state-guard-enforced, not id-uniqueness-enforced); stale-`PROCESSING` recovery
exists and never blindly retries an ambiguous case; the Phase 3 provider-disabled backlog is addressed; no template
content is ever faked; the BFF, frontend, and legacy email service are all untouched; unit and integration tests and
lint all pass.

## 20. Phase 5 handoff

Phase 4 deliberately does **not** implement: BFF proxy routes for `/internal/providers`/`/internal/senders`, any
frontend UI, template designer/rendering/versions (the `TEMPLATE` content-mode boundary in §1 exists precisely to
wait for this), provider delivery/bounce/complaint webhooks (so `DELIVERED`/`BOUNCED`/`COMPLAINED` remain
theoretical statuses — nothing in this phase ever sets them), a suppression list, Notification Service integration,
bulk jobs, or DLQ admin/redrive endpoints. The legacy email service, the legacy BFF `EMAIL_SERVICE_URL` config, the
legacy `POST /api/emails/send`, the forgot-password flow, and the CRM send-email modals are all untouched — verified
by inspection, no file under any of those paths was modified.

Whatever Phase 5 turns out to be should be able to build directly on: a real, tested SMTP send path; encrypted
per-tenant credentials; deterministic provider/sender resolution; honest accepted-vs-delivered semantics; and a
reconciliation role that already closes the worker-crash gap Phase 3 left open.

**Do not start Phase 5 work in this session.**
