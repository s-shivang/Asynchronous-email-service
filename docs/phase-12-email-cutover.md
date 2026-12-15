# Phase 12 — Platform Email Cutover, Legacy Caller Migration & Safe Retirement

Phases 0-11 are frozen. This phase audited every email-sending path across the accessible platform
workspace, migrated what could be safely migrated without inventing new Email Service architecture,
and produced an honest, explicit register of what was **not** migrated and why. Phase 13
(production hardening) was explicitly **not** started.

**Status: CODE MIGRATION COMPLETE for the callers classified as migratable. PRODUCTION RETIREMENT
OF THE LEGACY EMAIL SERVICE IS PENDING** — see §9. This distinction is deliberate (spec §80-81):
this environment has no live production traffic to observe, no `.env` configuring the legacy
service exists in this workspace, and the legacy service's own source repository could not be
located on this machine at all. Nothing in this document claims the legacy service has been
retired.

## 1. Workspace audit scope and method

Audited by inspecting actual source, not documentation: `Asynchronous-email-service`,
`bff-service-triostack-suite`, `notification-service`, `frontend-triostacksuite-main`,
`triostack_crm_mobile_app` (all under `Desktop/mobile-app` — confirmed as the actual "Triostack"
workspace via `package.json` name/branding checks; `Desktop/Trio-CRM-Alpha` and other Desktop
folders are unrelated, differently-named legacy personal projects, not part of this platform).
Grepped for every pattern the phase specified (`nodemailer`, `createTransport`, `SMTP_*`,
`MAIL_*`, `EMAIL_SERVICE_URL`, `forgot-password`, `otp`, etc.) across all five repos, then read
every match's actual surrounding code rather than trusting the pattern alone.

**Not auditable from this workspace**: Docker shows `employee-service`, `payment-gateway-service`,
and `designation-service` containers running, but no source repository for any of them exists
anywhere on this machine (checked `/c/Users/ACER` to depth 4). They cannot be audited or modified
in this phase — see the Deprecated Path Register (§8) for how this is tracked, not silently
dropped.

## 2. Caller inventory

| # | Caller | Repository | Feature | Current endpoint | Mode | Tenant/org aware | Template source | Retry | Idempotency | Classification | Migration target | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `notificationPlanner.js` + `emailChannel.js` | notification-service | Cross-channel notification orchestration (EMAIL leg) | `POST /internal/emails` (Asynchronous Email Service, direct) | TEMPLATE | Yes (trusted event context) | Email Service canonical templates | Bounded backoff, DLQ (Phase 11) | `notification-delivery:<deliveryId>` | **A/B** (already Notification-orchestrated where relevant, direct otherwise) | Already compliant | **No change needed** (Phase 11) |
| 2 | `SendCustomerEmailModal.jsx` / `SendLeadEmailModal.jsx` (no attachment, no sender override) | frontend-triostacksuite-main | CRM "Send Email" row action | `POST /api/email/messages` (BFF → Async Email Service) | RAW | Yes (BFF-derived) | N/A (RAW) | Email Service owns it after acceptance | `crm-compose:<uuid>`, stable per compose session | **B** (was D via legacy proxy) | Migrated this phase | **Migrated** |
| 3 | Same modals, WITH an attachment or a Hostinger/Gmail sender override; `SendDocumentEmailModal.jsx` (always attaches a document PDF) | frontend-triostacksuite-main | CRM "Send Email" with attachment / chosen sender | `POST /api/emails/send` (BFF → legacy email-service) | RAW (multipart or JSON) | Only at the BFF hop (legacy service itself has no tenant concept) | N/A | Legacy service's own (opaque, unaudited — no source available) | None | **D** | Blocked: needs Email Service attachment support (new architecture) + sender-identity remapping | **Deferred — Deprecated Path Register** |
| 4 | `forgotPasswordProxy.service.js#sendOtpEmail` | bff-service-triostack-suite | Password-reset OTP email | `POST /api/v1/emails/send` (legacy email-service, direct from BFF) | RAW | No — genuinely no tenant/org exists at this point in the flow | N/A | Legacy service's own | None | **D** | Blocked: no platform/system-scope send capability exists in the Email Service yet (would require new architecture) | **Deferred — Deprecated Path Register** |
| 5 | `hostingerEmailProxy.service.js` / `gmailSmtpProxy.service.js` | bff-service-triostack-suite | "Connect your Hostinger/Gmail mailbox" config storage (proxies to separate `hostinger-email-storage-service` / `gmail-smtp-storage-service`) | CRUD only (`GET/POST/PATCH/DELETE /api/email-config/*`) | N/A | Yes | N/A | N/A | N/A | **F** (not an email-sending path at all) | Out of scope | **Not applicable** |
| 6 | `triostack_crm_mobile_app` (React Native) | triostack_crm_mobile_app | Forgot-password screen | Calls BFF's `/api/auth/forgot-password/*` (same flow as #4) | — | — | — | — | — | **A-equivalent** (frontend → BFF, no direct access) | Already compliant | **No change needed** |
| 7 | `employee-service`, `payment-gateway-service`, `designation-service` | *(no source in this workspace)* | Unknown | Unknown | Unknown | Unknown | Unknown | Unknown | Unknown | **Unclassifiable** | Cannot determine | **Deferred — Deprecated Path Register (audit access gap)** |

Classification key (per spec §2): A = already via Notification Service, B = direct to Async Email
Service, C = legacy Email Service (synchronous), D = legacy Email Service via direct SMTP-adjacent
contract (this platform's actual legacy path IS the synchronous service — there is no separate
raw-Nodemailer caller anywhere; C and D collapse into one real category here), E = dead/unused
(none found), F = unrelated/config-only.

## 3. Legacy Email Service findings

Source repository: **not present anywhere on this machine** — could not be independently audited.
Everything known about it comes from reading `bff-service-triostack-suite`'s proxy code
(`emailProxy.service.js`, `forgotPasswordProxy.service.js`) and its own comments, which is treated
as the caller's understanding, not verified ground truth:

- Endpoint: `POST /api/v1/emails/send` (matches the spec's "known historical characteristics"
  exactly — this was verified against actual current BFF source, not assumed).
- Static bearer token (`EMAIL_SERVICE_API_TOKEN`).
- Request accepts `{ from?, password?, to, cc?, bcc?, subject, body, content_type }` as JSON, or
  the same fields as `multipart/form-data` with `attachments`.
- **No tenant/org concept at all** — `emailProxy.service.js`'s own comment confirms
  `requireTenantAccess` only proves the *caller* is a real authenticated tenant/user; nothing is
  scoped downstream of that check.
- Sender resolution (`resolveSender()` in `emailProxy.service.js`): a caller-supplied `from` with
  no `password` is passed through as a display-name override on the legacy service's own gateway
  account; a request with neither field gets this BFF's own shared-mailbox credentials
  (`EMAIL_FROM_ADDRESS`/`EMAIL_FROM_PASSWORD`, env-only, never browser-supplied).
- **No real per-provider relay**: even the "send as your connected Hostinger/Gmail mailbox"
  feature only sets a display `From:` address — the actual SMTP authentication still runs through
  whichever credentials the BFF supplies. This was already documented as a known limitation in the
  pre-existing code comments, not a new finding invalidated by migration.
- No `.env` configuring `EMAIL_SERVICE_URL`/`EMAIL_SERVICE_API_TOKEN` exists in this workspace, so
  this integration has never been exercised locally here — its actual current production
  reachability could not be tested from this environment.

**Critically: no browser-supplied SMTP password was found anywhere.** `emailSend.service.js` (the
frontend's only caller of this legacy endpoint) never sends a `password` field — only `from`
(a display address string). Item §52's specific concern (`smtpPassword`/`mailPassword` reaching
the new architecture) does not apply because the browser never held one to begin with, on either
the old or new path.

## 4. Legacy BFF route findings

`bff-service-triostack-suite/src/routes/email.routes.js` mounts `POST /api/emails/send` (plural —
deliberately distinct from `/api/email/*`, singular, the Phase 4+ Async Email Service family)
behind `authenticateSession + requireTenantAccess` only — **no specific permission code is
enforced** on this route today, unlike `/api/email/messages` which requires
`email_messages.send`. This is a genuine, pre-existing access-control difference this migration
surfaces (not introduces): any authenticated tenant user with software access could always send an
arbitrary email through the legacy route, whereas the new route's permission_code (from Phase 5)
gates it. **Operational note for rollout**: verify `email_messages.send` is actually granted to
whichever roles use the CRM "Send Email" action before/during cutover, so migrated users are not
unexpectedly blocked — this could not be verified from this workspace (no live
identity-access-service to query).

Current callers of `/api/emails/send` found (frontend only): `emailSend.service.js`
(`packages/shared-features/src/integrations/emailSend.service.js`), used by the three CRM modals
(§2 rows 2-3) and by `forgotPasswordProxy.service.js` server-side (§2 row 4). No other caller
found anywhere in the audited workspace. The route is **not removed** in this phase (two real
callers — the attachment/sender-override CRM path and password-reset OTP — still depend on it; see
§43/§50's explicit "do not delete before every caller is migrated").

## 5. Direct SMTP/Nodemailer findings

**None**, anywhere in the audited workspace, outside `Asynchronous-email-service`'s own authoritative
provider-execution layer (`src/providers/smtp/*`, which is the new system's own correct SMTP
implementation, not a caller to migrate). `notification-service` has zero SMTP code (confirmed in
Phase 11's audit, re-confirmed here). `frontend-triostacksuite-main`'s two matches
(`HostingerSmtpConfigPage.jsx`, `GmailSmtpConfigPage.jsx`) are config-entry UIs for the storage
services in §2 row 5 — they never construct an SMTP connection in the browser or call SMTP
directly; they POST configuration fields to the BFF, which proxies to the storage services.

## 6. Notification Service findings

Unchanged in this phase, confirmed still fully compliant: exclusively uses the Asynchronous Email
Service (Phase 11), no legacy code, no SMTP. Full regression run in §11 confirms no drift.

## 7. Frontend / mobile caller findings

`frontend-triostacksuite-main`: the three CRM "Send Email" modals (§2) were the only production
email-sending UI found. `triostack_crm_mobile_app` (React Native): no direct email code at all —
its forgot-password screen calls the BFF's `/api/auth/forgot-password/*`, the same flow as §2 row
4, and never touches SMTP, the legacy email-service, or the Async Email Service directly. Neither
frontend holds an Email Service internal token, an SMTP password, or the legacy email-service's
token — confirmed by the same grep audit (§1) turning up zero matches for any of those patterns in
either frontend codebase.

## 8. Deprecated Path Register

Per spec §71: everything that could not be migrated this phase, explicit and undisguised.

| Caller | Reason not migrated | Risk | Temporary mitigation | Owner | Required future action |
|---|---|---|---|---|---|
| CRM composer: attachment sends, and sends using a chosen Hostinger/Gmail "from" override | The new Email Service's send API (Phase 2) has no file-attachment support at all; a Hostinger/Gmail "from" override has no equivalent in the Phase 9 sender-identity model. Both are genuine new-architecture items, explicitly out of scope for a caller-migration phase. | Low-medium: keeps a working feature on an already-running legacy path with no tenant/org enforcement; no new risk introduced by this phase, but the underlying legacy service was already unaudited/unscoped before Phase 12. | Continues to work exactly as before (no capability regression); the simple/default compose case is already migrated (§2 row 2), so most manual sends now use the new architecture. | Email Service maintainers | Add attachment support (new Email Service phase) and/or a sender-identity mapping story for connected mailboxes, then extend `emailSend.service.js`'s routing condition. |
| Password-reset OTP email | Genuinely no tenant/org context exists at this point in the auth flow (email lookup precedes knowing which tenant, if any, owns the account) — the Email Service's frozen trust boundary (Phase 0) requires both on every accepted message, by design, and Phase 12 is explicitly not a "modify Email Service architecture" phase. Faking `tenant_id=1`/`organization_id=1` is explicitly prohibited by spec §10 and was not done. | Medium: this is a security-sensitive flow (OTP delivery) still running through an unaudited, unscoped legacy service. Not worsened by this phase, but not improved either. | Continues to work exactly as before; no behavior change. | BFF / Identity platform owners | Decide and build a genuine platform/system-scope send capability in the Email Service (e.g. a documented reserved system tenant, or an identity-service-owned trusted-send path) — a deliberate architecture decision for a future phase, not a Phase 12 workaround. |
| `employee-service`, `payment-gateway-service`, `designation-service` | Source repository not present in this workspace at any accessible path; cannot audit or modify code that cannot be located. | Unknown — these services were not proven to send email at all; they were only observed running in Docker. | None needed unless a future audit locates their source and finds a legacy email path. | Whoever owns those repos | Re-run this phase's audit against their actual source once it is accessible from a workspace that has it. |

No caller was silently left unmigrated without appearing in this table.

## 9. Legacy Email Service retirement status: **PENDING**

Per spec §84, retirement requires operational evidence this environment cannot produce:

- [ ] Zero active callers — **not proven**: §8 lists two real callers still on the legacy path.
- [ ] Zero legacy route traffic for an agreed observation window — **not measurable**: no live
      deployment/traffic exists in this workspace to observe.
- [x] No frontend references remain *for the migrated case* — the simple-compose path is fully off
      the legacy route; the attachment/sender-override case still references it deliberately (§8).
- [ ] No backend references remain — `forgotPasswordProxy.service.js` still calls it deliberately (§8).
- [ ] Rollback window satisfied — not applicable; nothing has been cut over that requires a
      rollback window yet at the infrastructure level (see §12).
- [x] New Email Service stable — confirmed via full regression (§11).

**Conclusion: legacy retirement is explicitly marked PENDING, not complete.** This document does
not claim the legacy service has been safely retired.

## 10. Template mapping

The migrated caller (CRM composer's simple case) uses RAW mode, not TEMPLATE mode — it is
inherently free-text ad hoc composition (a user typing a one-off subject/body), which spec §11-14
anticipates as a legitimate case: "RAW mode may remain supported... where email is manually
composed." No canonical `template_code` was created for it, and none was needed. No other migrated
caller exists this phase that would have benefited from a `template_code` mapping (the two
deferred callers, §8, remain on the legacy path and were not given new template codes since they
are not moving yet).

## 11. Sender mapping

The migrated caller intentionally omits `sender_identity_id` — falls back to whatever
provider/sender the tenant has configured as default in Phase 9 (explicit id → default → priority
fallback, unchanged since Phase 4). No Hostinger/Gmail-specific sender mapping was created (see §8
— that capability doesn't exist yet in the new architecture).

## 12. Idempotency strategy per migrated caller

`crm-compose:<uuid>` — generated once per compose session (when the "Send Email" modal opens),
stored in a `useRef`, reused across a manual retry of the SAME failed attempt within that same
modal session, and only regenerated the next time the modal opens fresh. This directly satisfies
spec §20-21: a lost-response retry reuses the same key (same email, not a duplicate); a genuinely
new compose action always gets a fresh key.

## 13. Suppression behavior

The migrated caller goes through the Email Service's normal acceptance path
(`POST /internal/emails` via the BFF's `/api/email/messages` relay) — Phase 10 suppression
enforcement applies automatically, with zero special-casing in the frontend. A `422` with
`error.code === "SUPPRESSED"` is caught in `emailSend.service.js` and surfaced as a
`SuppressedRecipientError` with a clear, non-retryable message
("This recipient can't receive email right now (suppressed) -- no message was sent.") — the
composer does not retry it and does not treat it as a generic send failure.

## 14. Error/retry mapping (migrated caller)

| Response | Handling |
|---|---|
| `202` / `200` (idempotent replay) | Success — `{ queued: true, emailId }` returned to the caller. |
| `422` with `error.code = "SUPPRESSED"` | `SuppressedRecipientError` — shown to the user, never retried automatically. |
| Any other `4xx`/`5xx`/network error | Surfaced as the underlying `ApiError`'s message via the existing catch block in each modal — the user sees an error and may click Send again, which is a **new** logical compose attempt only if the modal is reopened; retrying within the same open modal reuses the same idempotency key (§12). |

The composer does not implement its own retry loop — consistent with spec §29: the caller retries
only the handoff (implicitly, via the user clicking Send again with the same key), and the Email
Service owns everything after acceptance.

## 15. Tenant/org isolation

Unchanged and unweakened: the migrated request goes through `authenticateSession` +
`requireTenantAccess` + `requirePermission` exactly like every other `/api/email/*` route (Phase
5), with tenant/org derived from the verified session, never from the request body. No new code
path in this phase reads tenant/org from anywhere else.

## 16. Nullable-user handling

Unchanged: the BFF's existing `asyncEmail.controller.js#scopeOf()` already omits `X-User-Id`
correctly when `req.auth.userId` is null (a tenant/company-account session) — nothing in this
phase's frontend changes touches that logic; the composer never sends a user id itself.

## 17. BFF migration

**No BFF code was changed in this phase.** The route the migrated caller now uses
(`POST /api/email/messages`) already existed, fully built and tested, since Phase 5 — this phase
only pointed a frontend caller at it. Per spec §84 ("if BFF is not needed, DO NOT MODIFY IT").

## 18. Frontend migration

Files changed — all in `frontend-triostacksuite-main`:

- `packages/shared-features/src/integrations/emailSend.service.js` — added the routing decision
  (simple case → new Email Service; attachment/sender-override case → legacy, unchanged behavior),
  `generateIdempotencyKey()`, `SuppressedRecipientError`.
- `apps/web/src/modules/crm/components/SendCustomerEmailModal.jsx`,
  `SendLeadEmailModal.jsx`, `SendDocumentEmailModal.jsx` — generate a stable per-compose-session
  idempotency key; pass the `sendEmail()` result through to `onSent`.
- `apps/web/src/modules/crm/pages/CustomersPage.jsx`, `LeadsPage.jsx`, `ProposalsPage.jsx`,
  `QuotationsPage.jsx`, `AgreementsPage.jsx`, `InvoicesPage.jsx` — the six `onSent` call sites now
  show "Email queued." when the new path ran, "Email sent." when the legacy path ran (spec §32:
  never claim "sent" for a send that was only queued).

## 19. Legacy compatibility shim

None was built. The legacy route (`/api/emails/send`) is left exactly as it was — this phase did
not wrap it, translate it, or add a shim layer, because it still has two genuine callers (§8) that
need its actual current behavior (attachments, arbitrary tenant/org-free sends), not a translated
version of it.

## 20. Feature flags

**None added.** The routing decision in `emailSend.service.js` is a deterministic function of the
request shape (has an attachment? has a sender override chosen?) — not a flag, and not something
that needs a rollout toggle, since both paths already coexist safely with zero dual-send risk (see
§21).

## 21. Environment changes

**None.** No env var was added, renamed, or removed in any repo this phase. `EMAIL_RAW_SEND_CALLERS=bff`
(Asynchronous Email Service) already permitted the `bff` caller to send RAW-mode messages before
this phase — confirmed by reading the existing `.env`, not assumed.

## 22. PM2 / network changes

**None.** No process topology change was made or is needed — the migrated caller uses an HTTP
route that already existed and was already running.

## 23. Tests added

`frontend-triostacksuite-main` has no test framework (confirmed unchanged since earlier phases) —
verification for the frontend changes in this phase was `npm run lint` (0 errors), `npm run
check:architecture` (0 violations, 718 files), and a successful production `npm run build`, the
same standard every prior frontend-touching phase in this project has used. No backend repo's code
was modified this phase (§17), so no backend test suite required new tests — all three existing
backend suites were re-run for regression only (§11).

## 24. Mailpit / cross-service verification

The migrated path's exact contract (RAW-mode body shape, `Idempotency-Key` propagation, tenant/org
header derivation) was verified by direct code cross-reference against:
- the BFF's `asyncEmail.controller.js#sendMessage` relay and its existing, passing test coverage
  (`tests/asyncEmailProxy.test.js`), which already proves header/body forwarding correctness for
  this exact route;
- the Email Service's frozen RAW-mode acceptance schema and Phase 11's own live cross-service
  smoke test (successful handoff, idempotent replay, suppression, wrong-scope, null-user — all
  proven against a real running `email-api` + PostgreSQL + Mailpit instance).

**A full live browser-driven trace through a real running BFF was not executed this phase**: no
`.env` exists for `bff-service-triostack-suite` in this workspace (confirmed — only `.env.example`
is present), so a BFF instance cannot be started here, and constructing one from scratch (plus a
mocked identity-access-service to satisfy `requireTenantAccess`) was judged out of proportion to
what this specific, already-well-covered code path needed. **Recommend manual QA verification of
the CRM "Send Email" action (no attachment, no sender override) against a real running environment
before considering this specific UI action production-verified end-to-end.**

## 25. Duplicate-send / idempotency proof

Not re-proven with a new test this phase — this is the exact mechanism (stable
`Idempotency-Key` → `POST /internal/emails` → `200`/`202` with the same `email_id` on replay)
Phase 11's live cross-service smoke test already proved against the real Email Service. This
phase's frontend change only supplies that same header correctly; it does not alter the mechanism.

## 26. Password-reset / OTP result

**Not migrated this phase** — see §8. No test was run against it because no code path changed;
existing behavior is unaffected.

## 27. CRM manual-email result

Verified by code-level trace (§24) rather than a live end-to-end run, for the reasons stated
there. The three modals' existing manual QA behavior for attachments/sender-override sends is
unchanged (still legacy path, still works as before).

## 28. Secret audit

Searched all five repositories' git-tracked files for `.env`/`.env.*` — only `.env.example` files
(and `notification-service/.env.test`, a fixture file with an obviously fake token, not a
production secret) are tracked anywhere; no real `.env` file is committed in any of the five repos.
No email-related secret (`EMAIL_SERVICE_API_TOKEN`, `EMAIL_FROM_PASSWORD`,
`ASYNC_EMAIL_SERVICE_API_TOKEN`, `HOSTINGER_EMAIL_SERVICE_API_TOKEN`,
`GMAIL_SMTP_SERVICE_API_TOKEN`, `SECRET_ENCRYPTION_KEY`) has a real value in any tracked file —
every one is a `change-this-*`-style placeholder.

**One unrelated observation surfaced during this audit, outside Phase 12's email scope**:
`bff-service-triostack-suite/.env.example` has roughly 20 non-email service tokens (mostly the
`CSP_*` family) sharing one identical, non-placeholder-looking literal value instead of the
`change-this-token` convention every other entry uses. This is not a leaked *email* credential and
is outside this phase's remit, but it does not follow the file's own established placeholder
pattern and is worth an operator's independent check that it is genuinely an intentional shared
example value and not an accidentally-committed real secret. Not reproduced here beyond noting
which variable-name family it affects.

## 29. Legacy-route usage evidence

**Not observable from this environment** — no live deployment, no request logs, no metrics
pipeline is reachable from this workspace. This is stated plainly per spec §80: this is a code-only
migration environment, not a production observation post.

## 30. Zero-usage observation window

**Not started.** Per §9/§29, there is no traffic to observe zero usage of. This must happen in an
actual deployed environment before legacy retirement can proceed — recommended window 24-72 hours
per spec §42's example, actual choice belongs to whoever owns the production deployment.

## 31. Rollback plan

- **Migrated caller** (CRM composer, simple case): rollback means reverting
  `emailSend.service.js`'s routing condition to always use `sendViaLegacyEmailService` (a one-line
  change, since both code paths already exist side by side in the same file) and redeploying the
  frontend build. No data migration, no email replay — any email already accepted by the Async
  Email Service (`queued: true` returned) remains its responsibility permanently; rollback affects
  only *future* sends after the revert, never emails already accepted (spec §74).
- **Deferred callers** (§8): nothing to roll back — their code was not changed.
- General rule applied throughout: rollback always means *switching future traffic back*, never
  resending an already-accepted email through the other path.

## 32. Legacy service stop/removal status

**Not stopped, not removed.** Two real callers still depend on it (§8); per spec §43-44, disabling
traffic must precede stopping the process, which must precede removing config/code — none of those
steps are appropriate yet given active callers remain.

## 33. Production cutover readiness

**Code migration ready** for the one caller classified as migratable in this environment (§2 row
2). **Not ready** for a full platform cutover — two real, identified callers remain on the legacy
path by deliberate, documented decision (§8), and the legacy service itself, plus the other
Docker-visible services (§1), could not be verified from this workspace at all. A deployment
engineer following the checklist in §34 should treat this as a *partial, first-slice* cutover, not
a platform-wide one.

## 34. Recommended production cutover sequence (adapted from spec §72)

1. Confirm the target environment's Email Service has appropriate SMTP/provider configuration and
   at least a default sender identity per tenant that will use the migrated composer (or accept
   the provider-default fallback).
2. Verify `email_messages.send` is granted to whatever roles currently use the CRM "Send Email"
   action (§4's access-control note) — do this *before* deploying, to avoid an unexpected
   permission-denied regression.
3. Deploy `bff-service-triostack-suite` — no changes in this phase, but confirm
   `ASYNC_EMAIL_SERVICE_URL`/`ASYNC_EMAIL_SERVICE_API_TOKEN` are correctly configured in that
   environment's real `.env` (this workspace could not verify that, since no `.env` exists here).
4. Deploy `frontend-triostacksuite-main` with this phase's changes.
5. Manually QA the CRM "Send Email" action (no attachment, no sender override) against the real
   environment — this is the live verification this workspace could not perform (§24).
6. Monitor Email Service acceptance/outbox/worker health as normal (existing Phase 6
   observability) for the new traffic category.
7. Begin the zero-usage observation window for the legacy route's *other* callers only once/if a
   future phase migrates them too — not applicable yet for this slice, since two real callers
   remain intentionally on the legacy path.

## 35. Deviations/decisions

- Migrated only the caller that could be moved without inventing new Email Service architecture
  (per the phase's own explicit top-level constraint); everything else that could not be migrated
  under that constraint is in the Deprecated Path Register (§8), not silently left out.
- Chose feature-shape-based routing (attachment/sender-override presence) over a feature flag,
  since the decision is a deterministic property of each individual send, not a rollout stage.
- Declined to fabricate `tenant_id=1`/`organization_id=1` for the password-reset flow, per spec
  §10's explicit prohibition, even though this leaves that flow unmigrated.
- Declined to build a live BFF+identity-service test harness (§24) as disproportionate to the
  verification value it would add, given the underlying mechanism is already proven at both the
  Email Service and BFF-proxy layers independently.

## 36. Known risks/blockers

- The legacy Email Service's actual current behavior, security posture, and reachability are
  unverifiable from this workspace (no source, no `.env`). Any risk assessment of it beyond what
  its BFF-side contract reveals is out of reach here.
- `employee-service`/`payment-gateway-service`/`designation-service` are unaudited (§1/§8) — they
  may or may not send email through a legacy path; unknown.
- The `email_messages.send` permission requirement on the new path (§4) is a real, if minor,
  access-control change from the legacy route's "any authenticated tenant user" behavior — verify
  role grants before rollout.
- The `.env.example` observation in §28 is outside this phase's scope but worth an operator's
  independent look.

## 37. Exact Phase 13 handoff

Phase 13 (production hardening) was explicitly **not** started. What Phase 13 (or whoever runs
the actual production rollout first) will need to do before this phase's work can be called
complete:
1. Deploy per §34 and run the manual QA step that could not be run here.
2. Observe real legacy-route traffic and complete a genuine zero-usage window before touching
   legacy retirement — this document deliberately stops short of claiming that evidence exists.
3. Decide, as a real architectural conversation (not a Phase 12 workaround), how the Email Service
   should support the two deferred callers in §8 — attachments and platform/system-scope sends —
   then extend the routing condition in `emailSend.service.js` accordingly once those exist.
4. Independently investigate `employee-service`/`payment-gateway-service`/`designation-service`
   once their source is accessible, using this document's audit method as a template.
5. Follow up on the `.env.example` observation (§28) with whoever owns
   `bff-service-triostack-suite`'s secret management.
