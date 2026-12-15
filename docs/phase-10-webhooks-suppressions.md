# Phase 10 — Provider Webhooks, Delivery Events, Suppressions & Delivery Feedback

Phases 0–9 are frozen. This phase adds inbound delivery feedback: provider webhook ingestion, durable raw-event
storage, idempotent asynchronous processing, delivery-state tracking, bounce/complaint-driven suppression, and
admin/BFF/frontend surfaces for both. Phase 11 (Notification Service integration) is explicitly **not** started here.

## 1. The distinction this phase is built around

- **Provider acceptance** (Phase 2–6): "the provider accepted this for delivery." Synchronous, happens at send time,
  already fully built (`email_messages.status = ACCEPTED`, `provider_message_id` set).
- **Delivery feedback** (this phase): "what actually happened to it after that" — `DELIVERED`, `BOUNCED`,
  `COMPLAINED`, or a transient `DEFERRED`. Asynchronous, arrives later (seconds to days), and only for providers that
  have a webhook channel at all.

SMTP has no webhook channel. Nothing in this phase pretends otherwise — the SMTP provider config never gets a
webhook secret, and `providerWebhook.registry.js` has no `smtp` entry. This phase is provider-neutral by
construction: adding a real webhook-capable provider (SES, Resend, SendGrid) later means writing one new adapter
module, never touching the ingestion controller, the processor, or the state machine.

## 2. Provider webhook adapter contract

`src/webhooks/providerWebhook.interface.js` defines the shape every adapter must satisfy:

```
verifyWebhook({ rawBody, headers }, { webhookSecret }) -> boolean
parseWebhook({ rawBody, headers }) -> object[]              // raw, provider-native events
normalizeWebhookEvent(rawEvent) -> {
  externalEventId, externalMessageId, eventType, normalizedType, bounceClassification,
  recipientEmail, occurredAt, safePayload
}
getWebhookCapabilities() -> { supportsWebhook: true }
```

`src/webhooks/providerWebhook.registry.js` maps `provider_code -> adapter factory`, entirely separate from
`providers/provider.registry.js` (the send-side registry) — not every send-capable provider has webhooks (SMTP never
will), and the reverse could in principle be true too. No provider-specific `if` statement exists above this
boundary: the ingestion controller and the processor only ever call the three interface methods.

### The dev/test fixture

`src/webhooks/providers/test.webhookAdapter.js` is a deterministic, HMAC-SHA256-signed fixture (`provider_code =
'test'`, seeded as an inert catalog row by migration 007). It exists purely so the real ingestion → verification →
persistence → processing pipeline can be exercised end to end without live SES/Resend/SendGrid credentials — it is
**not** a stand-in for a real provider's wire format.

Production safety is enforced twice, independently:
1. Schema level: the `'TEST'` provider_type exists, but seeding a row does nothing by itself.
2. Code level (the actual gate): `providerWebhook.registry.js`'s factory for `'test'` returns `null` when
   `NODE_ENV === "production"`, regardless of any database state. An admin flipping a config's `active` flag in
   production can never expose this endpoint for synthetic events.

## 3. Webhook ingress

```
POST /webhooks/providers/:providerCode/:providerConfigId
```

Mounted in `app.js` **before** the global `express.json()` and **outside** the `/internal` auth chain entirely — no
`internalAuth`, no `trustedScope`, no `X-Tenant-Id`/`X-Organization-Id`. Providers cannot send Triostack session
headers; auth here is signature verification alone. This is also never proxied through the BFF (`Provider → BFF →
Email Service` is explicitly the wrong shape) — providers call this service directly.

The route owns its own `express.raw()` body parser (`type: () => true`, bounded by
`EMAIL_WEBHOOK_MAX_PAYLOAD_BYTES`) so the exact bytes the provider sent are available for signature verification
before any JSON parsing happens.

Ownership resolution (`webhookIngestion.service.js`):
1. Look up `provider_config_id` from the URL — the **one** legitimate unscoped-by-tenant lookup in this codebase
   (`providerConfig.repository.js#findByIdForWebhookUnscoped`, explicitly commented as never reusable from a
   tenant-authenticated path). `tenant_id`/`organization_id` are read **from this row**, never from the URL, the
   body, or any header.
2. Confirm `provider_config.provider_code` matches the URL's `:providerCode` and the config is active — otherwise a
   flat 404 (never a more specific error that would hint at why: wrong code, archived, or nonexistent are
   indistinguishable to an unauthenticated caller).
3. Resolve the adapter via `providerWebhook.registry.js`. No adapter (SMTP, or `'test'` in production) → 404.
4. Decrypt the stored `webhook_secret_encrypted` (same `credentialEncryption.js` envelope as provider credentials)
   and call `adapter.verifyWebhook`. Failure → 401, and the request is **not persisted** (an unverified payload has
   no audit value and storing arbitrary unauthenticated bodies is its own risk).
5. `parseWebhook` → one or more raw events; each is normalized, fingerprinted, and inserted via
   `webhookEvents.insertReceived` (idempotent — see §5) **before** the HTTP response is sent. Processing itself never
   happens inline.
6. Respond `200` once every event in the delivery is durably stored, regardless of whether it was new or a
   duplicate — acknowledgment never depends on the async processor succeeding.

Only a small allowlisted header subset (`content-type`, `user-agent`, `x-request-id`) is ever persisted or logged;
nothing that could carry credentials or session material survives into `headers_safe`.

## 4. Durable storage and idempotency

`email_webhook_events` (migration 007) stores every accepted event before processing. Idempotency key:

```
fingerprint = sha256(providerCode + ":event:" + externalEventId)                       // preferred
            | sha256(providerCode + ":fallback:" + eventType + ":" + externalMessageId
                     + ":" + recipientEmail.toLowerCase() + ":" + occurredAt)           // fallback
```

(`src/webhooks/webhookIdempotency.js`.) The fallback is a documented, accepted limitation: two genuinely different
events for the same message/recipient/type at the exact same provider-reported instant, from a provider that
supplies no event id of its own, collapse into one. This is a correctness trade-off for providers without a stable
id, not a bug for providers that have one.

`UNIQUE (provider_config_id, fingerprint)` with `INSERT ... ON CONFLICT DO NOTHING` is the actual concurrency
guarantee — not application-level locking. A duplicate delivery (the same webhook POSTed twice, or two concurrent
requests racing) inserts nothing the second time; `insertReceived` detects this and returns the already-stored row,
so ingestion always acknowledges cleanly regardless of duplication, and downstream processing never sees the same
logical event twice.

## 5. Asynchronous processing

`email-webhook-processor` (`src/roles/webhookProcessor.role.js`, `src/services/webhookProcessor.service.js`) is a
pure-PostgreSQL polling role — same shape as `email-reconciliation`, no Redis/BullMQ dependency at all. This is what
makes the "Redis outage must not lose an event" requirement trivial: the public endpoint already committed the row to
PostgreSQL before this role ever runs, so a Redis outage cannot affect it either way.

Each tick claims a bounded batch with `FOR UPDATE SKIP LOCKED` (`claimBatchForProcessing`, `RECEIVED` or
due-for-retry `FAILED` rows), and processes each event in its own transaction — one event's failure never blocks the
batch.

### Matching (never guess by email alone)

1. `external_message_id` is required to even attempt a match — no `external_message_id` → `UNMATCHED` immediately.
2. Look up the local message by `provider_message_id` (`findByProviderMessageIdInScope` — scoped by the tenant/org
   the *provider config* established, never anything the event body claims). No match → `UNMATCHED`.
3. If the event names a recipient email, match it to that message's recipient row by normalized address. If it
   doesn't, and the message has exactly one recipient, resolve to that recipient unambiguously; otherwise
   `UNMATCHED`.

An `UNMATCHED` event is never discarded — it stays in `email_webhook_events` with `failure_reason` set, visible via
the admin API, available for later reconciliation.

### The delivery state machine (`src/webhooks/deliveryStateMachine.js`)

Pure logic, no I/O — unit-tested directly (`tests/unit/deliveryStateMachine.test.js`).

- `DEFERRED`/`UNKNOWN` never mutate `email_recipients.status` at all. `DEFERRED` is not a value in that frozen enum
  (migration 002) — it means "still trying," an attempt-in-progress signal, not a recipient outcome. It is recorded
  in `email_webhook_events` for audit only.
- **`SOFT_BOUNCE` is treated the same way as `DEFERRED` — non-terminal, event-only.** Only `HARD_BOUNCE` ever writes
  `BOUNCED` to `email_recipients.status`. This was corrected after review, before any real webhook-capable provider
  went live: an earlier version of this module applied `BOUNCED` for *both* bounce classifications. Combined with the
  BOUNCED/DELIVERED mutual-exclusivity rule below, that would have **permanently blocked a legitimate later
  `DELIVERED`** for a provider that reports a temporary failure and then successfully retries the same message — a
  real and likely scenario, since a soft bounce by definition means "try again," not "never again" (the same
  reasoning §6's suppression policy already applied to soft bounces, just not yet applied to recipient *status*). The
  event itself, with its `bounce_classification`, is still always recorded in `email_webhook_events` regardless —
  nothing about visibility/audit changed, only whether it's written to the recipient's live status. Proven end to end
  in `tests/integration/webhookDelivery.test.js` ("a soft bounce followed by a legitimate DELIVERED still applies").
- **Out-of-order protection:** if the event's `occurred_at` is older than the recipient's `last_webhook_event_at`,
  it's rejected as stale — a late `DEFERRED` (or anything else) can never downgrade an already-applied `DELIVERED`.
  An event with no `occurred_at` at all gets no such protection (there's nothing to compare against) and is treated
  as current.
- **Terminal-conflict table**, not a numeric rank: `DELIVERED` and a `HARD_BOUNCE`'s `BOUNCED` are mutually exclusive
  and neither ever overwrites the other. `COMPLAINED` is the one exception allowed to supersede either (a complaint
  can legitimately arrive after delivery) and is itself final — nothing ever supersedes `COMPLAINED`.
- Re-applying the same status is an idempotent no-op (`reason: "idempotent_replay"`), never an error — this is what
  makes duplicate-webhook safety hold even if two different (but logically identical) events somehow both got
  processed.

`bounce_classification` (`HARD_BOUNCE`/`SOFT_BOUNCE`) comes straight from the provider's own structured data via the
adapter's `normalizeWebhookEvent` — this service never infers it from free-text reason strings. A bounce event with no
classification supplied at all (a provider that doesn't distinguish) is treated as a real, terminal `BOUNCED` — the
non-terminal exemption applies only to an *explicit* `SOFT_BOUNCE`, never to "we don't know."

### Message-level status (`deriveMessageStatus`)

Recomputed from **all** of a message's current recipient statuses after every applied transition, guarded so it only
ever runs for a message already in a `DELIVERY_FEEDBACK_ELIGIBLE_STATUSES` state (`ACCEPTED`, `DELIVERED`,
`PARTIALLY_DELIVERED`, `BOUNCED`, `COMPLAINED`, `DELIVERY_UNKNOWN`):

- All recipients uniformly `DELIVERED`/`BOUNCED`/`COMPLAINED` → that status.
- A mix that includes at least one confirmed delivery → `PARTIALLY_DELIVERED` (the frozen status built exactly for
  this — never flattened into a false single certainty).
- A mix with no confirmed delivery yet (e.g. one bounce, others still pending) → `null`, meaning "leave the message
  status unchanged" — there isn't enough information yet to commit to anything new.

Every applied change (recipient and message level) goes through the same `statusTransitions.append` audit mechanism
every other phase uses — history is never mutated, only appended to.

### Retry and recovery

A processing failure (an unexpected exception, not a rejected/unmatched event — those are terminal outcomes, not
failures) marks the event `FAILED` with a bounded exponential backoff (`EMAIL_WEBHOOK_RETRY_BASE_MS` doubling per
attempt, capped at `EMAIL_WEBHOOK_RETRY_MAX_MS`) up to `EMAIL_WEBHOOK_MAX_PROCESSING_ATTEMPTS`, after which it stays
`FAILED` with no further automatic retry — never an infinite loop on a poison event. From there, `POST
/internal/webhook-events/:id/reprocess` resets it back to `RECEIVED` for the next tick to pick up; this is safe by
construction because the processor re-derives everything from the immutable stored payload, never from any mutable
external state.

## 6. Suppression model

`email_suppressions` (migration 007). Policy:

- **Auto-suppress** on `HARD_BOUNCE` and on `COMPLAINED`.
- **Never** blanket-suppress on `SOFT_BOUNCE` — a soft bounce means "try later," not "never again." This is the
  conservative default the spec explicitly required, and it is consistent end to end with §5's fix: a soft bounce is
  treated as non-terminal at *both* the recipient-status level and the suppression level, not just one of the two.
- **Manual** suppression (`POST /internal/suppressions`) always writes `reason: 'MANUAL'` — the other reasons
  (`BOUNCE`, `COMPLAINT`) only ever originate from the webhook processor.
- Always tenant/org scoped — there is no global or cross-tenant suppression list, and every lookup uses the same
  `utils/emailAddress.js` normalizer message acceptance uses, so "is this address suppressed" and "is this the same
  address as that recipient row" can never silently disagree.
- A partial unique index (`tenant_id, organization_id, normalized_email) WHERE active`) is the actual "at most one
  active suppression" guarantee; `suppressIfNotActive` treats the resulting unique-violation on a race as "already
  suppressed, nothing to do," never an error.
- **Release** (`POST /internal/suppressions/:id/release`) is never a delete — it sets `active = false` plus
  `released_at`/`released_by_user_id`/`release_reason`. A later re-suppression of the same address is always a new
  row, preserving the full history rather than reactivating or overwriting the old one.

### Acceptance-time enforcement (`emailAcceptance.service.js`)

Suppression is checked for every recipient, for every classification — a `TEST`-classified send does **not** silently
bypass it. Resolved before the idempotency reservation, so a fully-suppressed send never reserves a key or touches
`email_outbox`:

- **Single recipient, suppressed:** the whole request is rejected outright (`422 UNPROCESSABLE`), never `QUEUED`.
- **Multiple recipients, some suppressed:** the message is still accepted; suppressed recipients are inserted
  directly with `status = 'SUPPRESSED'` and `suppressed_reason` set (never the default `PENDING`), while the
  remaining recipients proceed normally. Per-recipient truth is preserved end to end — nothing is silently dropped
  from the request, it's recorded as `SUPPRESSED` on that specific row.
- **All recipients suppressed** (including the single-recipient case): rejected the same way as the single-recipient
  case — a message with zero deliverable recipients is never queued.

As defense-in-depth, `emailWorker.service.js` additionally filters `SUPPRESSED`-status recipients out of the list it
hands to the provider executor before every send attempt — a suppression created *after* acceptance (e.g. a
webhook-driven one, between accept and the worker actually running) still can't reach the provider.

## 7. Admin & BFF surfaces

Internal APIs (`/internal/*`, tenant-scoped, same auth chain as every other admin route in this service):

| Method | Path | Purpose |
|---|---|---|
| GET | `/internal/webhook-events` | List (filterable: provider_code, normalized_type, processing_status, email_id, recipient_email, received_from/to) |
| GET | `/internal/webhook-events/:id` | One event, redacted payload/headers as stored |
| POST | `/internal/webhook-events/:id/reprocess` | Reset `PROCESSED/FAILED/UNMATCHED` → `RECEIVED` |
| GET | `/internal/suppressions` | List (filterable: reason, source, active, search, created_from/to) |
| POST | `/internal/suppressions` | Manual suppression (`{ email, note? }`) |
| GET | `/internal/suppressions/:id` | One suppression |
| POST | `/internal/suppressions/:id/release` | Release (`{ release_reason? }`) |
| POST | `/internal/providers/:id/webhook-secret` | (Re)issue a provider config's webhook signing secret — plaintext returned exactly once |

BFF (`/api/email/*`, `bff-service-triostack-suite/src/routes/asyncEmail.routes.js`), same trusted proxy pattern as
every other route in that file:

| Path | Permission code |
|---|---|
| `GET/POST /api/email/suppressions`, `GET/POST .../release` | `email_suppressions.manage` |
| `GET /api/email/webhook-events[/:id]` | `email_delivery.view` (read-only observability over the existing delivery domain — not a distinct capability) |
| `POST /api/email/webhook-events/:id/reprocess` | `email_suppressions.manage` (a state change, gated on the nearest "manage this delivery-feedback data" code) |

`email_suppressions.manage` is newly defined this phase (`docs/phase-5-permission-upload.csv` in the BFF repo) — the
spec's permission list gave no distinct code for suppression administration.

## 8. Frontend

`frontend-triostacksuite-main`: a fourth tab, **Suppressions**, added to `EmailSettingsTabs.jsx` (Templates |
Providers | Senders | Suppressions), reusing the exact catalogue/filter/pagination/modal patterns the Templates and
Providers pages already established (`DataTable`, `PageHeader`, `SearchInput`, `Select`, `Pagination`,
`ConfirmDialog`). `EmailSuppressionsPage.jsx` lists suppressions with reason/source/status badges and search/filter;
`AddSuppressionModal.jsx` handles manual suppression; release reuses `ConfirmDialog`.

No separate **Webhooks** configuration tab was added: nothing about webhook ingestion is tenant-configurable through
this UI in this phase (SMTP, the only send-capable provider today, has no webhook channel at all; the dev/test
fixture's secret is issued through an internal-only API, not a settings surface). This is a deliberate scope decision,
not an oversight — added if/when a real webhook-capable provider ships and something about it genuinely needs
tenant-facing configuration.

No Delivery Events UI was added to the frontend either. Per the Phase 8/9 audits (reconfirmed at the start of this
phase), the Phase 6 delivery-detail UI this would have extended does not exist on the frontend — there was nothing to
attach a small delivery-events section to. This is documented as a known, correct scope reduction rather than a
silent gap.

This frontend has no test framework (a fact established in earlier phases and not changed here). Verification for
this phase's frontend work was: `npm run lint` (0 errors — pre-existing warnings elsewhere untouched),
`npm run check:architecture` (0 violations across 718 files), and `npm run build` (production build succeeds).

## 9. Testing

- **Unit** (`tests/unit/`): `deliveryStateMachine.test.js` (21 cases — every transition rule, out-of-order handling,
  terminal conflicts, message-status derivation, and the soft-bounce-non-terminal fix below), `webhookIdempotency.test.js`
  (7 cases — fingerprint stability, fallback behavior, collision avoidance across providers).
- **Integration** (`tests/integration/webhookDelivery.test.js`, against real PostgreSQL and a real running
  `email-api` role): hard bounce → auto-suppression → next send rejected; complaint → auto-suppression; soft bounce
  → no suppression and no recipient-status mutation; a soft bounce followed by a legitimate DELIVERED still applies;
  duplicate webhook delivery → processed once, one suppression, one stored event; out-of-order event → no downgrade
  of an applied `DELIVERED`; complaint-after-delivered → allowed transition; wrong-scope isolation → a webhook scoped
  to tenant A can never touch tenant B's message or create a cross-tenant suppression; manual suppression + release →
  blocks then un-blocks a send; multi-recipient send with one suppressed address → per-recipient truth preserved
  (suppressed skipped, others still queued).
- **Non-regression**: the full pre-existing suite was run after every change in this phase, not just at the end.
  Two real regressions were caught and fixed along the way (both in test fixtures, not backend logic):
  `tests/unit/emailWorker.service.test.js`'s default empty-recipients fixture started tripping the new
  all-suppressed guard, and `tests/unit/roles.test.js` / the migration-cycle integration test still hard-coded the
  pre-Phase-10 role/migration lists. Final state: **319/319 unit tests, 101/101 integration tests** passing (BFF:
  **75/75** across its own suite, including 6 new Phase 10 proxy-mapping tests).
- **Post-implementation review finding, fixed before any real provider went live**: an external review of this
  document caught that the original state machine applied terminal `BOUNCED` for *both* hard and soft bounces, which
  — combined with the by-design BOUNCED/DELIVERED mutual exclusivity — would have permanently blocked a legitimate
  later `DELIVERED` for a provider that reports a temporary failure and then successfully retries. Fixed by treating
  `SOFT_BOUNCE` as non-terminal (event-only, like `DEFERRED`) rather than writing it to `email_recipients.status` at
  all; only `HARD_BOUNCE` is a real terminal `BOUNCED`. See §5 for the full explanation and
  `tests/unit/deliveryStateMachine.test.js`/`tests/integration/webhookDelivery.test.js` for the tests added to prove
  it, both passing.
- Also caught and fixed during this phase (both were real defects, not test-only issues): a Postgres
  parameter-type-inference error in `setDeliveryFeedbackStatusInScope` (`$4` used both as an assignment target and in
  a bare `CASE WHEN $4 = 'DELIVERED'` comparison — fixed with an explicit `::varchar` cast), and missing
  pagination defaults in `suppression.service.js`/`webhookEventAdmin.service.js#list` (an omitted `limit` query
  param reached the repository as `undefined`, producing an SQL `NaN` — fixed by applying the same
  `EMAIL_ADMIN_LIST_DEFAULT_LIMIT`/`MAX_LIMIT` bounding every other admin list service already uses).
- **SMTP/Mailpit regression**: `tests/integration/smtpSend.test.js`'s full pipeline test (accept → publish → worker →
  SMTP → Mailpit) still passes unchanged — Phase 10 never touches the SMTP send path itself, only what happens to a
  recipient/message *after* a message reaches ACCEPTED.

## 10. Known risks, deviations, and deferred items

- **Fallback fingerprint collision risk** (§4): accepted, documented limitation for providers with no stable event
  id — not applicable to any provider actually integrated yet (SMTP has no webhooks; the only webhook adapter
  shipped, `'test'`, always supplies an event id).
- **`/webhooks/providers/:providerCode/:providerConfigId` vs. the Phase 0 draft's `/webhooks/email/:provider`**:
  documented as a deliberate correction in `docs/architecture.md` §2, not an unnoticed drift — see there for the
  reasoning (signature verification needs to know the tenant's secret before the body is even parsed).
  Not yet integrated: no real webhook-capable provider (SES/Resend/SendGrid) is wired up — only the dev/test
  fixture exists. Adding one is scoped as: one new adapter module satisfying `providerWebhook.interface.js`,
  registered in `providerWebhook.registry.js`, plus that provider's own catalog/config rows. No changes to the
  ingestion controller, the processor, the state machine, or any admin/BFF/frontend surface are expected.
- **No Delivery Events frontend UI** (§8): scope reduction, not a gap — see above.
- **No "Webhooks" settings tab** (§8): scope reduction, not a gap — see above.

## 11. Phase 11 handoff

Phase 11 (Notification Service integration) was explicitly **not** started. What Phase 11 will find already in
place: a working, tested delivery-feedback pipeline (webhook → normalize → state machine → recipient/message status
→ suppression); admin visibility into both raw events and suppressions; suppression enforcement already wired into
the one existing send path (`emailAcceptance.service.js`). What Phase 11 will still need to decide for itself:
whether/how Notification Service should be told about delivery feedback (there is no outbound event/webhook *from*
this service today — only inbound), and whether Notification Service sends should route through this service's
suppression list before Phase 11 begins (out of scope here, and no code in this phase assumes an answer either way).
