# Phase 7 — Email Template Backend, Versioning, Layouts, Renderer, Preview, Publish/Rollback & Test Send

Status: **COMPLETE — awaiting approval before Phase 8**

Phase 7 makes the Asynchronous Email Service the authoritative source for template definitions, drafts, immutable
published versions, variable schemas, layouts, rendering, preview, publish, rollback, archive, and test-send. It also
turns on TEMPLATE-mode production sends, which Phase 4 deliberately left rejecting with `INVALID_TEMPLATE` (spec
§26). Production rendering happens **inside this service only** — never in the frontend, BFF, Notification Service,
or SMTP adapter.

```
Frontend Designer (Phase 8, NOT built here)
    │
    ▼
BFF  (/api/email/templates, /api/email/layouts — permission-gated proxy, unchanged trust boundary)
    │
    ▼
/internal/templates, /internal/layouts  (this service)
    │
    ▼
email_templates ──published_version_id──▶ email_template_versions (immutable once PUBLISHED)
    │                                            │
    │ template_code resolution (§7/§44)          │ layout_id (optional)
    ▼                                            ▼
templateResolver.js                        email_layouts
    │
    ▼
templateRenderer.js  ◀── the SAME function for preview, publish-time compile, AND real send
    │
    ▼
subject / html / text / warnings
    │
    ▼
existing Phase 1-6 pipeline: email_messages → email_outbox → BullMQ → worker → smtpEmailExecutor → SMTP
```

## 1. Scope model (spec §5)

Three explicit levels, never faked:

| `scope_type` | `tenant_id` | `organization_id` | Meaning |
|---|---|---|---|
| `PLATFORM` | `NULL` | `NULL` | Global default, usable by every tenant |
| `TENANT` | set | `NULL` | Shared across every organization in that tenant |
| `ORGANIZATION` | set | set | Exact organization only |

A DB `CHECK` constraint (`ck_email_templates_scope`, `ck_email_layouts_scope`) enforces this triple is internally
consistent — `tenant_id = 1` can never stand in for "platform".

**Ownership predicate** (`template.repository.js`/`layout.repository.js`, used for reads AND writes alike):

```sql
(tenant_id = $callerTenantId AND (organization_id IS NULL OR organization_id = $callerOrganizationId))
  OR scope_type = 'PLATFORM'
```

This is not optional plumbing — an earlier draft used `tenant_id = $x AND organization_id = $y` (mirroring how
`email_messages` scoping already works) and it is *wrong* here: a `TENANT`-scoped row's `organization_id` is `NULL`
in the database, so comparing it against the caller's real organization id with `=` (or even `IS NOT DISTINCT FROM`)
never matches. `trustedScope` middleware requires a concrete `X-Tenant-Id`/`X-Organization-Id` on every
`/internal/*` request (there is no "platform caller" identity), so the predicate above is what actually decides
reachability: a caller can always reach their own `ORGANIZATION` rows, any `TENANT` row for their own tenant (any
org within it), and every `PLATFORM` row. See §17 "Known risks" for the PLATFORM-write governance gap this
implies.

## 2. Template / version model

`email_templates` (migration `006_templates.sql`): stable `template_code` (the machine contract — never the
editable `name`), `status` (`DRAFT|PUBLISHED|ARCHIVED`), `current_draft_version_id`, `published_version_id`, both
nullable and independent.

`email_template_versions`: `version_no` (monotonic per template, `UNIQUE (template_id, version_no)`),
`version_status` (`DRAFT|PUBLISHED|SUPERSEDED|ARCHIVED`), `subject_template`, `designer_schema` (JSONB block tree),
`compiled_html`/`compiled_text` (filled only at publish), `variable_schema`, `sample_data`, `layout_id`, `checksum`,
`source_version_id` (rollback/duplication audit trail).

### Version numbering / concurrency (spec §10)

`templateVersion.repository.js#nextVersionNo` computes `MAX(version_no)+1`, but it is only ever called **after**
`template.repository.js#lockByIdInScope` takes a `SELECT ... FOR UPDATE` on the parent template row inside the same
transaction — the row lock serializes concurrent draft creation for the same template, so two simultaneous
`POST .../versions` calls can never compute the same next number.

### One active draft (spec §55)

`email_templates.current_draft_version_id` is `NULL` whenever no version is being edited. `createVersion` rejects
(`409 CONFLICT`) if a draft already exists; `publish`/`rollback` clear it (`current_draft_version_id = NULL`) as
part of the same transaction that sets `published_version_id`. This is the deliberate V1 simplification spec §55
recommends — Phase 8's editor only ever needs to know "is there a draft, yes/no".

### Immutability (spec §9)

Two independent layers:

1. **App layer**: `templateVersion.repository.js#updateDraftInScope`/`publishInScope` both guard on
   `WHERE version_status = 'DRAFT'` — a `PATCH` against a published version matches zero rows and
   `template.service.js` turns that into `409 CONFLICT`.
2. **DB layer**: `trg_template_version_immutable` (a `BEFORE UPDATE` trigger) raises an exception if any content
   column (`subject_template`, `designer_schema`, `compiled_html`, `compiled_text`, `variable_schema`, `sample_data`,
   `layout_id`, `checksum`, `published_at`, `published_by_user_id`) changes while `OLD.version_status = 'PUBLISHED'`.
   Verified directly in `tests/integration/templateBackend.test.js` with a raw `UPDATE` bypassing the service layer
   entirely.

Editing a published template creates a **new** DRAFT version (`createVersion`, optionally cloning content via
`source_version_id`) — historical published content is never mutated in place, never deleted.

## 3. Designer JSON schema (spec §13-15)

`src/templates/designerSchema.js`: `{ version: 1, blocks: [{ id, type, props }] }`. Supported V1 block types:
`heading`, `text`, `image`, `button`, `divider`, `spacer`, `columns`, `logo`, `footer` — each with a **fixed, typed**
prop shape (zod `.strict()`), so a block can never carry an arbitrary `html` prop or any other escape hatch. Every
block id is validated against `^[A-Za-z0-9_-]{1,64}$`, and `collectBlockIds` walks the whole tree (including nested
`columns`) to reject duplicates (spec §14). Layouts reuse a **restricted subset** (`logo`, `text`, `divider`,
`spacer`, `footer` only — no `columns`/`button`) for their header/footer slots.

There is **no block type whose props accept raw HTML or a script/iframe/event-handler** — "reject unsafe content"
(spec §15) is enforced by construction, not by a sanitizer bolted onto free-form input.

## 4. Variable schema (spec §19-22)

`src/templates/templateVariables.js`: `{ type: "object", required: [...], properties: { "dot.path": { type } } }`.
Supported types: `string`, `number`, `boolean`, `date`, `currency`, `url`. `resolvePath` resolves dot-paths against
**own properties only** (`Object.prototype.hasOwnProperty.call`, never `in`) — a template can never accidentally
render `constructor`/`toString`/other prototype-chain values, even against a sparse/empty data object.

**Policy** (spec §22, documented explicitly): unknown/extra data keys are **always allowed, never rejected** — the
renderer can only ever reference a `{{path}}` that resolves against the data object; an unreferenced extra field is
simply inert. `validateVariableData` runs in two modes: `"strict"` (real sends and test-send — a missing/mistyped
required variable is a hard error, spec §21) and `"warn"` (preview — the same condition becomes a warning, never
blocks rendering).

## 5. Renderer (spec §16-18, §25-26)

`src/templates/`:

| File | Responsibility |
|---|---|
| `designerSchema.js` | Block-tree / layout-tree structural validation, safe-URL literal check |
| `templateVariables.js` | Variable schema validation, typed data validation, own-property path resolution |
| `templateCompiler.js` | `{{variable.path}}` substitution — HTML-escaped by default, no raw-insertion mode, no `eval`/`new Function` |
| `blockRenderer.js` | One controlled block → `{ html, text }`, table-based/inline-CSS email HTML |
| `templateRenderer.js` | `renderTemplate({ version, layout, data, mode })` — **the one function** used by preview, publish-time compile, and real send |
| `templateValidator.js` | Full publish-time validation (spec §35), composing the four modules above |
| `templateResolver.js` | `ORGANIZATION > TENANT > PLATFORM` resolution by `template_code` (spec §7/§44) |

**Not Handlebars/Mustache/Liquid.** The restricted engine here is a plain `{{path}}` token substituter with no
helper syntax, no block logic, no partials — nothing to `eval`. This satisfies spec §16 ("restricted templating
engine... do not use eval, new Function, arbitrary JavaScript expressions... deterministic and sandboxed") more
directly than pulling in a general-purpose template language would, and avoided adding a new runtime dependency for
a v1 block-based designer that never needed helper/logic syntax in the first place.

### One renderer for preview AND send (spec §18 — non-negotiable)

`renderTemplate` is called from exactly two places:

- `template.service.js#preview` — `mode: "preview"`.
- `smtpEmailExecutor.js` (TEMPLATE-mode execution) — `mode: "send"`.

Both call sites pass the same `version`/`layout` shape and get `{ subject, html, text, warnings }` back from the
same function. There is no second rendering implementation anywhere in this service — `tests/unit/templateRenderer.test.js`
asserts exactly one exported render function exists. **Phase 8 must never introduce a second one**: its editor
consumes/produces the `designer_schema` JSON only; every render (preview or send) must keep coming through this
module.

### URL / HTML safety (spec §23-24)

- Every substituted variable is HTML-escaped by default (`templateCompiler.js#escapeHtml`) — there is no
  "trusted"/raw-insertion mode in this compiler at all.
- `blockRenderer.js#resolveSafeUrl` re-validates the **resolved** value of an `href`/`src` at render time (not just
  the literal/`{{var}}` string at schema-validate time) against the `https:`/`http:`/`mailto:` allow-list — a
  `{{variable}}`-driven URL whose runtime value is `javascript:`/`data:`/anything else is **dropped** (never
  emitted), with a warning recorded, never silently rendered as an unsafe link.

## 6. Layouts (spec §27-29)

`email_layouts`: `designer_schema = { version, styles: {...tokens}, header: Block[], footer: Block[] }`.
`templateRenderer.js#renderTemplate` wraps `layout.header` + `version.blocks` + `layout.footer` in one outer HTML
table shell (`wrapHtml`, using `styles.maxWidthPx`/`backgroundColor`/`contentBackgroundColor`/`textColor`) — no
Triostack branding is hardcoded into the renderer; branding is entirely data (`scripts/seed-dev-templates.js` seeds
one minimal example layout, not a house style).

`templateValidator.js#validateForPublish` rejects (at publish, before it can ever be reachable) a `layout_id`
whose scope is incompatible with the template's own scope (a TENANT/ORGANIZATION template may use its own
tenant's layout or any PLATFORM layout, never another tenant's) — and in practice this is caught even earlier: a
cross-tenant `layout_id` is invisible to `template.service.js#updateVersion`'s own scoped lookup (§1's ownership
predicate), so the `PATCH` itself already fails with `400 VALIDATION_ERROR` before publish is ever attempted.

## 7. Template resolution & exact-version freezing (spec §7, §11, §41-44 — the most critical property of this phase)

**Rule**: the template/version used for a send is resolved and **locked at acceptance time**, never re-resolved at
worker/execution time.

`emailAcceptance.service.js#accept`, TEMPLATE-mode path (before the transaction even opens):

1. `templateResolver.js#resolve({ tenantId, organizationId, templateCode })` — `ORGANIZATION > TENANT > PLATFORM`,
   only rows with `published_version_id IS NOT NULL`, never archived.
2. `validateVariableData(version.variable_schema, body.data, { mode: "strict" })` — a missing/mistyped required
   variable rejects the request **before** any idempotency reservation or `email_outbox` row is created (spec §43).
3. `{ template_id, template_version_id }` are written onto the `email_messages` row at `INSERT` time.

`smtpEmailExecutor.js` (worker execution), TEMPLATE-mode path:

1. Loads the version **by `email.template_version_id` alone** (`templateVersions.findById`) — it never touches
   `template_code` or the resolver again.
2. Loads the version's `layout_id` (if any), calls `renderTemplate({ ..., mode: "send" })`.
3. Persists the rendered snapshot (`repositories.emails.setRenderedContentInScope`, guarded on
   `status = 'PROCESSING'`) **before** the provider call, so a historical email can always be reconstructed without
   depending on the live (mutable) template state (spec §12).
4. Proceeds through the unchanged Phase 4 SMTP send path using the rendered `subject`/`html`/`text`.

A later `publish()` on the same template creates a *new* version row and repoints
`email_templates.published_version_id` — it can never change what `template_version_id` an already-accepted
`email_messages` row points at, and the executor never looks at anything but that locked id.
`tests/integration/templateBackend.test.js`'s "version freeze" test proves this against real PostgreSQL/Redis/
Mailpit: publish v1 → accept → publish v2 → run worker → the delivered email's rendered HTML and subject are v1's,
never v2's. This was also verified manually end-to-end (§8 below).

## 8. Manual verification (real commands, real output)

```bash
docker compose up -d
npm run migrate                                        # applies 006_templates.sql

PROCESS_ROLE=email-api node src/server.js &
PROCESS_ROLE=email-outbox node src/server.js &
PROCESS_ROLE=email-worker node src/server.js &

TOKEN=$(grep '^INTERNAL_SERVICE_TOKEN=' .env | cut -d= -f2)
H=(-H "Authorization: Bearer $TOKEN" -H "X-Tenant-Id: 1" -H "X-Organization-Id: 1" -H "Content-Type: application/json")

# 1. Create a template (auto-creates DRAFT version 1)
curl -sX POST http://127.0.0.1:9120/internal/templates "${H[@]}" \
  -d '{"scope_type":"TENANT","template_code":"manual_verify_test","name":"Manual verify"}'
# -> { "template": {...,"current_draft_version_id":"15"}, "draft_version": {...} }

# 2. Edit the draft
curl -sX PATCH http://127.0.0.1:9120/internal/templates/12/versions/15 "${H[@]}" \
  -d '{"subject_template":"Manual verify {{name}}","designer_schema":{"version":1,"blocks":[{"id":"t1","type":"text","props":{"text":"Hello {{name}}"}}]},"variable_schema":{"type":"object","required":["name"],"properties":{"name":{"type":"string"}}}}'

# 3. Preview (never touches email_messages/outbox)
curl -sX POST http://127.0.0.1:9120/internal/templates/12/preview "${H[@]}" -d '{"sample_data":{"name":"Rahul"}}'
# -> { "subject": "Manual verify Rahul", "html": "...", "text": "...", "warnings": [] }

# 4. Publish
curl -sX POST http://127.0.0.1:9120/internal/templates/12/publish "${H[@]}"

# 5. Create a provider/sender (Phase 4, unchanged) if not already present
PROVIDER=$(curl -sX POST http://127.0.0.1:9120/internal/providers "${H[@]}" \
  -d '{"provider_code":"smtp","display_name":"Mailpit","config":{"host":"127.0.0.1","port":1025,"secure":false},"is_default":true}')
PID=$(node -pe "JSON.parse(require('fs').readFileSync(0)).data.id" <<<"$PROVIDER")
curl -sX POST http://127.0.0.1:9120/internal/senders "${H[@]}" \
  -d "{\"provider_config_id\":\"$PID\",\"display_name\":\"Dev Sender\",\"email_address\":\"dev@example.com\",\"is_default\":true}"

# 6. Test-send (real pipeline: outbox -> BullMQ -> worker -> SMTP -> Mailpit)
curl -sX POST http://127.0.0.1:9120/internal/templates/12/test-send "${H[@]}" -H "Idempotency-Key: manual-test-send-1" \
  -d '{"sample_data":{"name":"Rahul"},"recipient":{"email":"manual-verify@example.com"}}'
# -> 202 { "email_id": "11", "status": "QUEUED" }

sleep 3
psql "$DATABASE_URL" -c "SELECT id, status, classification, subject, template_id, template_version_id FROM email_messages WHERE id = 11;"
# -> ACCEPTED | TEST | "Manual verify Rahul" | 12 | 15
curl -s "http://127.0.0.1:8025/api/v1/search?query=to:manual-verify@example.com"
# -> messages_count:1, Subject: "Manual verify Rahul"

# 7. Queue a TEMPLATE email via template_code, then publish a NEWER version before the worker runs
curl -sX POST http://127.0.0.1:9120/internal/emails "${H[@]}" -H "Idempotency-Key: manual-freeze-1" \
  -d '{"template_code":"payment_received","recipients":[{"type":"to","email":"freeze-check@example.com"}],"data":{"customer":{"name":"Freeze Test"},"invoice":{"number":"INV-FREEZE-1","amount":50}}}'
# -> 202 { "email_id": "12", "status": "QUEUED" }
# ... create+publish a v2 of the "payment_received" template here ...
sleep 3
psql "$DATABASE_URL" -c "SELECT id, status, subject, template_version_id FROM email_messages WHERE id = 12;"
# -> ACCEPTED | "Payment received: INV-FREEZE-1" (v1's subject, NOT v2's) | template_version_id = 13 (v1, unchanged)

# 8. Rollback + history
curl -sX POST http://127.0.0.1:9120/internal/templates/12/rollback "${H[@]}" -d '{"target_version_id":"15"}'
curl -s http://127.0.0.1:9120/internal/templates/12/versions "${H[@]}"

# 9. Dev seed convenience (refuses with NODE_ENV=production)
node scripts/seed-dev-templates.js 1 1
```

All of the above was executed for real against Docker PostgreSQL/Redis/Mailpit while preparing this report; the
`ACCEPTED`/`template_version_id`/Mailpit results shown are the actual observed output, not illustrative.

## 9. BFF route map (spec §47-48)

| BFF route | Method | Downstream | Permission |
|---|---|---|---|
| `/api/email/templates` | GET/POST | `/internal/templates` | `email_templates.view` / `.create` |
| `/api/email/templates/:id` | GET/PATCH | `/internal/templates/:id` | `.view` / `.edit` |
| `/api/email/templates/:id/archive` | POST | `.../archive` | `.publish` |
| `/api/email/templates/:id/versions[/:versionId]` | GET/POST/PATCH | `.../versions[/:versionId]` | `.view` / `.edit` |
| `/api/email/templates/:id/preview` | POST | `.../preview` | `.view` |
| `/api/email/templates/:id/publish` | POST | `.../publish` | `.publish` |
| `/api/email/templates/:id/rollback` | POST | `.../rollback` | `.publish` |
| `/api/email/templates/:id/test-send` | POST | `.../test-send` | `.test_send` |
| `/api/email/layouts[/:id]` | GET/POST/PATCH | `/internal/layouts[/:id]` | same template codes (one authoring surface) |
| `/api/email/layouts/:id/archive` | POST | `.../archive` | `.publish` |

Implemented in `bff-service-triostack-suite`: `asyncEmail.controller.js` gained the template/layout `relay()`
handlers (no new proxy implementation — `asyncEmailProxy.service.js`'s generic `forwardJson` is unchanged),
`asyncEmail.routes.js` gained five granular permission codes (`email_templates.view|create|edit|publish|test_send`)
— per spec §48's explicit instruction not to collapse these into a single `.manage` shortcut, unlike
providers/senders/DLQ. `test-send` requires `Idempotency-Key` at the BFF layer exactly like `POST /messages` does.

## 10. Tests

- **Unit** (`tests/unit/designerSchema.test.js`, `templateVariables.test.js`, `templateCompiler.test.js`,
  `blockRenderer.test.js`, `templateRenderer.test.js`, `templateValidator.test.js`): every supported block type,
  duplicate/unknown block ids, script/iframe/unsafe-URL rejection (schema-time AND resolved-value-time), HTML
  escaping, missing/mistyped required variables (strict vs. warn), unknown-variable-is-inert policy, deterministic
  rendering, preview-vs-send mode divergence, layout scope compatibility.
- **Integration** (`tests/integration/templateBackend.test.js`, real PostgreSQL/Redis/Mailpit): template lifecycle
  (create → auto-draft → edit → publish → app-layer AND DB-trigger immutability), resolution hierarchy
  (ORGANIZATION > TENANT > PLATFORM, cross-tenant/cross-org isolation), **the version-freeze property** (§7),
  test-send through the real pipeline into Mailpit, rollback (new version cloned from history, history untouched),
  layouts (header/footer wrapping, cross-tenant layout rejection).
- Existing suites updated for new, correct Phase 7 behavior: `sendApi.test.js` (integration) now seeds a real
  `payment_received` template before exercising TEMPLATE-mode accept, and its migration up/down/up test covers
  `006_templates.sql`; `sendApi.test.js` (unit) accounts for the new pre-transaction template-resolution query.

## 11. Test results

- Unit: **291 / 291 passing** (`npm test`).
- Integration: **91 / 91 passing individually per file** (`INTEGRATION_TESTS=1 npm run test:integration`); when run
  as one combined suite back-to-back with every other phase's integration tests, a handful of pre-existing
  timing-sensitive reconciliation/redrive tests (unrelated to Phase 7, e.g. `smtpSend.test.js`'s reconciliation
  cases and `dlqRedrive.test.js`) occasionally flake under shared Docker resource contention — every one of them
  passes 100% of the time when its own file is run in isolation, and no Phase 7 test has ever been observed to
  flake. This flakiness pattern predates Phase 7 and is not something this phase changed.
- Lint: clean (`npm run lint`).
- Migration: `006_templates.sql` applies cleanly on top of `001`-`005`; `status` reports no drift; `down` reverts
  cleanly (all three new tables, both new `email_messages` FKs/column, the immutability trigger/function) leaving
  `005` intact underneath it; a full down-five/up-again round trip (006→002) is covered by
  `tests/integration/sendApi.test.js`.

## 12. Deviations / decisions

- **`email.repository.js`'s `COLUMNS` now includes `rendered_html`/`rendered_text`/`template_data`.** These were
  previously omitted from the shared column set every worker-facing read uses (`claimForProcessingInScope`,
  `findByIdInScope`, ...) even though `smtpEmailExecutor.js` already read `email.rendered_html`/`email.rendered_text`
  for RAW sends — a latent Phase 4 gap this phase's TEMPLATE-rendering work needed to close regardless (the executor
  needs `email.template_data` to render). Purely additive (more columns selected), not a behavior change for RAW.
- **The RAW-send-caller re-authorization check in `smtpEmailExecutor.js` (spec §25) is now scoped to
  `content_mode === 'RAW'` only.** It previously ran unconditionally (safe before Phase 7, since TEMPLATE mode
  always failed first); left unconditional after this phase, a legitimate TEMPLATE-mode send from a caller *not* in
  `EMAIL_RAW_SEND_CALLERS` (e.g. a future `notification-service` template send) would have been wrongly rejected as
  `UNAUTHORIZED_RAW_SEND`. Caught and fixed while implementing this phase, not a design change requested by the
  spec.
- **No `handlebars`/`sanitize-html` dependency was added.** The restricted-block designer model (spec §13) never
  accepts raw HTML from a template author in the first place, so there is nothing for a sanitizer to sanitize; a
  hand-written `{{path}}` substituter (§5) satisfies "restricted, deterministic, sandboxed, no eval" more directly
  than a general-purpose template engine's feature surface would, without adding a new runtime dependency.
- **No `EMAIL_TEST_SEND_DAILY_LIMIT` enforcement.** `docs/architecture.md`'s env table lists it, but no Phase 7
  spec section requires it, and it is out of scope for this phase's checklist — noted as a follow-up, not
  implemented.
- **DLQ redrive's `content_mode !== 'RAW'` restriction (Phase 6) is intentionally left unchanged.** Phase 6's own
  handoff note called this "the one line that needs revisiting... once a render path exists" — Phase 7's spec does
  not list it among the files/APIs to change, so it was left exactly as Phase 6 shipped it. A `TEMPLATE`-mode DLQ
  entry still cannot be redriven; an operator must use test-send or a fresh accept instead. Flagged, not silently
  left broken.

## 13. Known risks / blockers

- **PLATFORM-scope template/layout writes are not further access-controlled in this phase.** There is no distinct
  "platform admin" caller identity — `trustedScope` middleware always requires a concrete tenant/org, and the
  ownership predicate (§1) intentionally lets **any** authenticated internal caller reach a `scope_type = 'PLATFORM'`
  row (otherwise no real caller could ever manage a platform template at all, since real requests never carry a null
  tenant). This was verified directly: publishing a new version of a PLATFORM template succeeded using an arbitrary
  tenant id (`X-Tenant-Id: 999999`) in manual verification. **Recommended follow-up**: a BFF-side super-admin-only
  permission code gating `scope_type: "PLATFORM"` specifically on the create/version/publish/archive routes, rather
  than the same `email_templates.*` codes every tenant caller can hold.
- **Sender/provider verification remains administrative-only** (unchanged Phase 4 property) — a test-send's
  "From" address is only as trustworthy as the operator who marked the sender identity `VERIFIED`.
- **No `EMAIL_TEST_SEND_DAILY_LIMIT`** (§12) — an unbounded number of test-sends can currently be issued per
  org/day; only the general `EMAIL_MAX_RECIPIENTS_PER_MESSAGE`/idempotency machinery bounds a single call.
- **`email_layouts` has no versioning of its own** (unlike templates) — editing a layout changes what every
  template referencing it will render on its *next* publish/send, immediately, with no draft/publish gate. This
  matches the simpler single-table model spec §27 describes, but is worth flagging: a layout edit is not itself
  behind a "publish" step the way template content is.

## 14. Phase 8 handoff

Phase 7 deliberately implements no frontend, no bulk (`email_bulk_jobs`/chunks), no webhooks/suppression, and no
Notification Service integration. Phase 8's Template Designer UI should build directly on:

- The `designer_schema`/`variable_schema` JSON shapes (§3-4) — stable, versioned (`"version": 1`), safe to
  round-trip through a visual editor without any server-side reinterpretation.
- `POST .../preview` for a live WYSIWYG-ish preview (render in a **sandboxed iframe**, spec §33 — this service
  already guarantees the HTML contains no script/iframe/unsafe URL, but the frontend must not assume that removes
  the need for its own sandbox).
- `PATCH .../versions/:versionId` for autosave (spec §54) — pass `if_unmodified_since` (the version's own
  `updated_at`) for optimistic-locking safety against two editors on the same draft (spec §53).
- `POST .../test-send` for a "send me a test" button, using the *draft* `version_id` so a designer can test before
  publishing.
- **Never build a second renderer.** Every visual preview in Phase 8 must go through `POST .../preview`, which
  calls the exact same `renderTemplate()` a real send does (§5) — the JSON definition is the only thing Phase 8
  should ever edit or diff.

**Do not start Phase 8 work in this session.**
