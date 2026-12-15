# Phase 0 — Repository Audit & Baseline

Status: **COMPLETE — awaiting approval before Phase 1**
Date: 2026-09-11
Scope inspected: `Desktop/service/*` (BFF + frontend), `Desktop/Trio-CRM-Alpha-On-Premise` (Mongo CRM monolith),
`Desktop/Project/new services Document/new microservice/*` (43 Triostack PostgreSQL microservices),
`Desktop/New folder/Microservice/*` (HRMS services), `Desktop/New folder/Project/reference-tenant-organization-service`,
and the supplied PDF report *Triostack Asynchronous Email Service – Production Architecture, BFF Integration & Template UI Report v4*.

No existing file was modified during this phase. The only writes are this `docs/` folder inside the new,
not-yet-existing service directory.

---

## A. Existing architecture discovered

| Layer | What exists | Location |
|---|---|---|
| Browser app | One React 18 + Vite + Tailwind monorepo (`@triostack/web`), JS only, npm workspaces | `service/frontend-triostacksuite-main` |
| BFF | Express 4 CommonJS, no DB, ~600 files, one `routes/controller/proxy.service` triple per downstream | `service/bff-service-triostack-suite` |
| Identity / access | `identity-access-service` (port 8093) — **source not on disk**; consumed by BFF via `/internal/tenant-access/validate`, `/internal/sessions/check`, `/api/auth/me/permissions/check`, and by the Admin Portal via `/api/permissions` | external |
| Platform | `triostack-platform-service` — **source not on disk**; owns navigation (`/api/navigation/*`) and route records | external |
| Legacy email | `email-service` on port 4000, `POST /api/v1/emails/send`, static `EMAIL_SERVICE_TOKEN` — **source not on disk**; contract fully known from the BFF | external |
| SMTP credential stores | `Gmail-SMTP-Storage-Service` (4017 / BFF 9877) and `Hostinger-Email-Storage-Service` (BFF 9888): PostgreSQL, AES-256-GCM secrets, trusted headers | `Project/new services Document/new microservice/` |
| Queue reference | `WhatsApp-Bulk-Messaging-Service`: PostgreSQL + BullMQ + ioredis, SQL migrations, worker process, zod validation, tenant-scope middleware | same collection |
| Notification | **No standalone Triostack Notification Service on disk.** Trio-CRM-On-Premise has a Mongo `notifications` module (in-app + Expo push only, no email channel) | `Trio-CRM-Alpha-On-Premise/Backend/src/modules/notifications` |
| Shared auth lib | `triostack-suite-auth` (`verifyToken`, `AUTH_TYPES`, `hasPermission`, `createInternalApiClient`, `InternalServiceUnavailableError`) — **package source not on disk**, BFF depends on `file:../packages/triostack-suite-auth`; BFF `node_modules` is absent | external |
| Deployment | Native Node + PM2 (`ecosystem.config.js` per repo), nginx in front; Docker Compose used only in some services for Postgres | various |

## B. Current (legacy) email service architecture

Reconstructed from `bff-service-triostack-suite/src/services/emailProxy.service.js`, `forgotPasswordProxy.service.js`, `.env.example` lines 193–209 and the frontend `emailSend.service.js`:

- Synchronous relay: `POST http://localhost:4000/api/v1/emails/send`, `Authorization: Bearer <EMAIL_SERVICE_TOKEN>`.
- Body (JSON or multipart): `from`, `password` (optional mailbox password!), `to[]`, `cc[]`, `bcc[]`, `subject`, `body`, `content_type`, `attachments` (≤30 MB).
- No tenant/org concept. Sender resolution: caller `from`+`password` → SMTP as that mailbox; `from` only → gateway relay (allow-listed); neither → BFF shared mailbox `EMAIL_FROM_ADDRESS/EMAIL_FROM_PASSWORD`.
- Errors: `{ success:false, error:{ code, message } }`, 502 on mailbox rejection.
- No persistence, no retries, no queue, no templates, no delivery status, no DLQ.
- **Callers (inventory for Phase 12):**
  1. BFF `POST /api/emails/send` (`email.routes.js` → `emailProxy.service.js`) ← frontend `packages/shared-features/src/integrations/emailSend.service.js` ← `SendLeadEmailModal`, `SendCustomerEmailModal`, `SendDocumentEmailModal`, `LeadsPage`.
  2. BFF forgot-password OTP mail (`forgotPasswordProxy.service.js#sendOtpEmail`).
- Nodemailer behavior to port into the SMTP adapter is available from Trio-CRM's `common/utils/mailer.js` and `modules/auth/email.service.js` (Hostinger 465/SSL, Gmail 587/STARTTLS, per-tenant credential resolution, HTML escaping). The legacy service's own source is not on disk; its contract is.

## C. Current BFF conventions

- Entry `index.js` → `src/app.js`; `app.use(express.json())` after raw-body webhook mounts; 404 + 500 handlers at the end.
- Middleware chain per router: `authenticateSession` → `requireTenantAccess` → optional `requirePermission(code, codesToResolve)`.
- Proxy style to follow (newest, permission-aware): `whatsappCloudProxy.service.js` — `forwardJson(method, path, access, { params, body, permissionContext, requestId, idempotencyKey })`, headers `Authorization`, `X-Tenant-Id`, `X-Organization-Id`, `X-User-Id` (only when present), `X-Software-Id`, `X-Permission-Mode`, `X-Permission-Codes`, `X-Request-Id`, `Idempotency-Key`; `DownstreamServiceUnavailableError` → 503; `Idempotent-Replay` response header relayed.
- Controllers: thin `relay(method, buildPath, { buildBody, buildParams, auditAction })`, explicit query allow-lists, `sendAuditLog` fire-and-forget (`utils/auditClient.js`).
- Responses: `utils/response.js` → `{ success, message?, data? }` / `{ success:false, message }`.
- Tests: `node --test tests/**/*.test.js` with a fake downstream HTTP server (`tests/whatsappCloudProxy.test.js`). Proxy tests import only the proxy module, so they run without `triostack-suite-auth`.
- Env naming: `<NAME>_SERVICE_URL` / `<NAME>_SERVICE_API_TOKEN`; ports catalogued in `.env.example`.
- **Conflict:** `EMAIL_SERVICE_URL` / `EMAIL_SERVICE_API_TOKEN` are already the *legacy* service's variables. The new service must use distinct names until retirement (see N).

## D. Tenant / org / user context implementation

- `authenticateSession` → `req.auth = { authType: "user"|"tenant", tenantId, organizationId|null, userId?, sid }`.
- `requireTenantAccess` → validates via identity-access-service, sets `req.access = { tenantId, organizationId, softwareId }`. `userId` is read from `req.auth.userId ?? null` (tenant sessions have none → header omitted, never fabricated).
- Downstream services (Gmail/Hostinger/WhatsApp-bulk) read `x-tenant-id`, `x-organization-id`, optional `x-user-id`; WhatsApp-bulk validates them as numeric BIGINT strings and keeps them as strings (`tenantScope.js`).

## E. Existing static-token conventions

- Constant-time compare of `Authorization: Bearer <token>` against a single env value; 401 on missing/invalid; runs **before** tenant-scope middleware. Examples: `Gmail…/internalAuth.js` (`INTERNAL_BEARER_TOKEN`), `WhatsApp-Bulk…/authenticateInternalToken.js` (`STATIC_INTERNAL_TOKEN`), whatsapp-cloud-api-service & Hostinger (`INTERNAL_SERVICE_TOKEN`), tenant-organization-service (`TENANT_INTERNAL_API_TOKEN`).
- Platform-scope callers use `X-Permission-Mode: super_admin` with no tenant pair (whatsapp-cloud `forwardPlatformJson`).

## F. Existing DB / migration conventions

- PostgreSQL via `pg` directly (no ORM), parameterized SQL, one database per service (`gmail_smtp_storage`, `whatsapp_bulk_messaging`, …).
- Newer services: `src/db/pool.js` (`DATABASE_URL`), `src/db/migrate.js` applying `src/db/migrations/NNN_*.sql` in order inside a transaction, tracked in `schema_migrations(name, applied_at)`; `npm run migrate`. Older core services use `database/schema.sql` + `npm run db:setup`.
- Column style: `snake_case`, `tenant_id BIGINT NOT NULL`, `organization_id BIGINT NOT NULL`, `created_at/updated_at TIMESTAMPTZ DEFAULT now()`, status as `VARCHAR(32)` with app-level enums, partial unique index on `(tenant_id, organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL`, index naming `ix_<table>_<cols>` / `uq_<table>_<cols>`.
- Secrets at rest: AES-256-GCM, `SECRET_ENCRYPTION_KEY` (64 hex), stored as opaque `iv.tag.ciphertext` reference (`secretManager.js`).

## G. Existing Redis / BullMQ availability

- BullMQ 5 + ioredis 5 in `WhatsApp-Bulk-Messaging-Service` (`queues/bulkMessage.queue.js`, `workers/bulkMessage.worker.js`): lazy connection with `maxRetriesPerRequest: null`, deterministic `jobId`, `attempts` + exponential `backoff`, `removeOnComplete/Fail` ages, worker `concurrency` + `limiter`, SIGINT/SIGTERM close.
- No shared Redis instance is configured anywhere in the workspace `.env` files; each service gets its own `REDIS_URL`. Docker (29.5) and Compose (v5.1) are installed locally, so Redis/Postgres will be provided by Compose.

## H. Existing Notification Service EMAIL implementation

- None in the Triostack Suite workspace. The only "notification service" is Trio-CRM-On-Premise's Mongo module (`notification.service.js`) which writes in-app documents and sends Expo push; email in that product goes through `auth/email.service.js` / `mailer.js` directly with tenant SMTP credentials.
- Consequence: Phase 11 requires the real Triostack Notification Service source. Phase 0 delivers the contract + a drop-in client module spec (see `integration.md`). Trio-CRM-On-Premise cannot be the caller as-is: its `tenantId` is a Mongo ObjectId, not a BIGINT.

## I. Existing UI structure relevant to Settings → Communications → Email

- All product pages live under a product prefix: `/crm/...`, `/hrms/...`, `/blogs/...`. Route trees are code (`modules/<product>/routes.jsx`) wrapped in `<ProductRoute><ProductLayout softwareName=…/></ProductRoute>`.
- The sidebar is **data-driven** from triostack-platform-service navigation records (Admin Portal → Navigation Builder / Route Records). New pages are reachable by URL immediately but appear in the sidebar only after nav records are added in the Admin Portal.
- Shared, product-agnostic pages live in `apps/web/src/app/shared/pages/…` and are mounted by several products (e.g. `GmailSmtpConfigPage` at `<product>/gmail-smtp` and `<product>/integrations/gmail-smtp` in CRM and Blogs).
- `CompanySettingsPage` has tabs Branding / Addresses / Company Info / **Communication** (email/phone/POC only) / Working Hours / Lead Assignment.
- Design system: `@triostack/ui` (Button, Input, PasswordInput, Select, Card, Badge, StatusBadge, Toggle, Spinner, PageHeader, EmptyState, ErrorState, DataTable, Modal, Drawer, ConfirmDialog, SearchInput, Pagination, Toast, Tooltip, TiptapEditor…), lucide-react icons, Tailwind; `@dnd-kit` already a dependency (usable for the block designer).
- API rule: pages → services → `clients.bff` only; no `fetch`, no `VITE_*` secrets. Permission UX via `PermissionGuard` / `usePermissionContext`.
- Validation: `npm run build && npm run lint && npm run check:architecture` (frontend `node_modules` present).

## J. Existing permissions / RBAC mechanism

- Permission codes live in identity-access-service per `software_id`, managed in the Admin Portal (`modules/admin/services/permissions.service.js`: create/update/delete, `.xlsx` bulk upload keyed by `code` with columns Name, Code, Description). Roles map to codes there.
- Enforcement: BFF `requirePermission(code, codesToResolve)` → identity `/api/auth/me/permissions/check`; tenant sessions pass automatically; resolved codes forwarded as `X-Permission-Mode` / `X-Permission-Codes` for the downstream service to re-enforce (whatsapp-cloud pattern).
- Wildcards supported by `hasPermission` (e.g. `*.connection.view`).
- **No migrations for permissions exist in any repo here** → the mechanism is Admin Portal upload. Deliverable: a ready-to-upload permission sheet + docs (see `permissions.md` in Phase 5).

## K. Exact proposed new service path

```
C:\Users\badlu\Desktop\service\asynchronous-email-service\
```
Package name `asynchronous-email-service`; PM2 process names `email-api`, `email-outbox`, `email-worker` (+ optional `email-reconciliation`). Sibling of the BFF and frontend so the three repos ship together.

## L. Files / services that will eventually need modification

| Repo | File | Change | Phase |
|---|---|---|---|
| BFF | `src/app.js` | mount `/api/email` router (3 lines) | 5 |
| BFF | `.env.example`, `README.md` | add `ASYNC_EMAIL_SERVICE_*` block + table row | 5 |
| BFF | *(new)* `src/services/asyncEmailProxy.service.js`, `src/controllers/asyncEmail.controller.js`, `src/routes/asyncEmail.routes.js`, `tests/asyncEmailProxy.test.js` | new proxy family | 5 |
| BFF | `src/services/forgotPasswordProxy.service.js` | switch OTP mail to `POST /internal/emails` (critical queue) | 12 |
| BFF | `src/services/emailProxy.service.js`, `src/routes/email.routes.js` | **untouched** until Stage G; later thin shim or removal | 12+ |
| Frontend | `apps/web/src/modules/crm/routes.jsx` (+ other products that mount SMTP pages) | mount `settings/communications/email/*` routes | 8/9 |
| Frontend | `apps/web/src/app/shared/pages/CompanySettingsPage.jsx` | Communication tab: entry cards linking to Email settings | 8 |
| Frontend | *(new)* `apps/web/src/app/shared/pages/communications/email/**`, `apps/web/src/app/shared/services/emailPlatform.service.js` | pages + API service | 8/9 |
| Frontend | `packages/shared-features/src/integrations/emailSend.service.js` | migrate send modals to new API | 12 |
| Notification Service | external — add `emailServiceClient` per `integration.md` | 11 |
| Admin Portal data | permissions (identity) + navigation records (platform) via UI upload | 5/8 |

## M. Proposed port

`PORT=9120` for `email-api` (free in the BFF port catalogue; nearest neighbours 9100/9101/9188). Workers and outbox publisher expose no HTTP port (an optional `METRICS_PORT` may be added in Phase 13).

Docker host ports (Compose): PostgreSQL `5440`, Redis `6390`, Mailpit SMTP `1025` / UI `8025`.

## N. Proposed environment variables

See `architecture.md §6` for the full list. Highlights and deviations:

- **BFF:** `ASYNC_EMAIL_SERVICE_URL=http://127.0.0.1:9120`, `ASYNC_EMAIL_SERVICE_API_TOKEN`, `ASYNC_EMAIL_SERVICE_TIMEOUT_MS=15000`. *Deviation from the report's `EMAIL_SERVICE_URL`* because that name is already bound to the legacy service in the BFF; the canonical names can be reclaimed at Stage G.
- **Service:** `PORT`, `NODE_ENV`, `PROCESS_ROLE` (`api|outbox|worker|all`), `DATABASE_URL`, `REDIS_URL`, `REDIS_KEY_PREFIX=triostack:email`, `INTERNAL_SERVICE_TOKEN` (BFF), `INTERNAL_SERVICE_TOKEN_NOTIFICATION` (optional second caller identity), `SECRET_ENCRYPTION_KEY`, queue/retry/bulk tuning, webhook secrets.

## O. DB tables / migrations plan

Database `triostack_email`; migrations `src/db/migrations/NNN_<name>.sql` with paired `NNN_<name>.down.sql`. Full column plan in `database.md`.

| Migration | Tables | Phase |
|---|---|---|
| 001_core_messages | `email_messages`, `email_recipients`, `email_delivery_attempts`, `email_outbox`, `email_idempotency_keys` | 2 |
| 002_queue_dlq | `email_dlq_entries`, `email_status_transitions` | 3 |
| 003_providers_senders | `email_provider_catalog` (+seed rows), `email_provider_configs`, `email_sender_identities` | 4 |
| 004_templates | `email_layouts`, `email_layout_versions`, `email_templates`, `email_template_versions` | 7 |
| 005_suppression_webhooks | `email_suppressions`, `email_webhook_events` | 10 |
| 006_bulk | `email_bulk_jobs`, `email_bulk_chunks`, `email_bulk_recipients` | Bulk phase |
| 007_audit | `email_audit_events` | 6 (moved earlier if needed) |

## P. Route map

Full map in `api.md`. Summary:

- Service internal: `POST/GET /internal/emails`, `/internal/emails/:id/cancel`, `/internal/emails/bulk[…]`.
- Service management (`/api/email/*`): messages, templates (+preview/test-send/publish/rollback/versions/bulk-archive), layouts, providers (+test), senders, dlq (+redrive/resolve), suppressions, bulk-jobs (+cancel), messages/bulk-archive, messages/bulk-delete.
- Webhooks: `POST /webhooks/email/:provider`.
- BFF: `/api/email/*` → same paths; `/api/email/delivery` → `/api/email/messages`.
- Frontend: `/<product>/settings/communications/email/{templates,templates/new,templates/:id,templates/:id/versions,providers,senders,delivery,dlq,bulk-jobs}`.

## Q. Risk / conflict list

1. **Env-name collision** in the BFF (`EMAIL_SERVICE_URL`) — resolved by `ASYNC_EMAIL_SERVICE_*` names during migration.
2. **`triostack-suite-auth` and BFF `node_modules` absent** → the BFF cannot be started or fully tested in this workspace. Proxy-level tests still run with `node --test tests/asyncEmailProxy.test.js`. Full route tests need the package.
3. **identity-access-service / platform-service not on disk** → permissions and sidebar navigation must be uploaded through the Admin Portal; delivered as sheets + instructions, not code.
4. **No Triostack Notification Service on disk** → Phase 11 blocked until its source is provided; contract and client module delivered in advance.
5. **Legacy email-service source not on disk** → SMTP adapter ports the Nodemailer behavior from Trio-CRM (`mailer.js`) and the known contract; behavior parity verified with Mailpit.
6. **Frontend route prefix**: the report's `/settings/communications/email/...` cannot exist at the root (every product route needs an organization); mounted as `/<product>/settings/communications/email/...`.
7. **BIGINT ids**: peer services differ (UUID in WhatsApp-bulk, BIGSERIAL in core). Report mandates BIGINT → `BIGSERIAL`, transported as strings.
8. **Two permission sources** (BFF check + service re-check via `X-Permission-Codes`): the service must treat `/internal/*` callers as trusted service identities without permission codes.
9. **Mailbox passwords in legacy payloads**: the new send API rejects `password`; migration of the send modals must move to sender identities.
10. **Shared Redis** must be namespaced (`triostack:email`) to coexist with the WhatsApp bulk queue if the same instance is reused later.
11. **Retention**: rendered HTML per message can grow the DB; a `rendered_html` column with a size cap plus an `archived_at` policy is planned, object storage deferred.

## R. Phase-by-phase implementation plan (repo-grounded)

| Phase | Deliverable (concrete) |
|---|---|
| 1 Foundation | Service skeleton (`src/app.js`, `src/server.js`, `src/config/env.js` with zod validation, `src/db/pool.js`, `src/db/migrate.js`, `src/queue/connection.js`, middleware `authenticateInternalToken` / `tenantScope` / `requestContext` / `validate` / `errorHandler`, pino logger with redaction, `/health`, `/ready`, graceful shutdown), `docker-compose.yml` (postgres, redis, mailpit), `ecosystem.config.js`, Jest + supertest unit tests, README. |
| 2 Persistence + send | Migration 001, repositories, `POST /internal/emails` (202 after commit), `GET /internal/emails/:id`, `POST …/cancel`, idempotency, actor_type, nullable user_id, status transitions. Integration tests against Docker Postgres. |
| 3 Queue reliability | Outbox publisher (`PROCESS_ROLE=outbox`), three queues + DLQ, stable job ids, workers, retry classifier + backoff + jitter, DLQ persistence (migration 002), crash/Redis-outage tests. |
| 4 SMTP provider | Provider interface/registry, `smtp.adapter.js` (Nodemailer), migration 003, encrypted provider configs, sender identities, `/api/email/providers[/…/test]`, `/api/email/senders`, permission-header enforcement. |
| 5 BFF | `asyncEmailProxy.service.js` + controller + routes, `/api/email` mount, env + README, permission sheet `docs/permissions.md` + `permissions/email-permissions.csv`, `node --test`. |
| 6 Delivery admin | `/api/email/messages` (filters, pagination), detail with recipients/attempts/transitions, redrive, DLQ list/detail/redrive/resolve, audit events. |
| 7 Template backend | Migration 004, block-definition compiler → HTML/text, Handlebars strict rendering, sanitize-html, variable schema validation, preview, test-send (TEST classification), publish/rollback/archive/versions, layouts. |
| 8 Designer UI | Catalogue + editor + versions pages, block designer (@dnd-kit), inspector, variables, sample data, autosave, backend preview (sandboxed iframe), test send, publish/rollback; routes in CRM (+ products that host SMTP pages); Communication-tab entry cards. |
| 9 Provider/Sender UI | Providers, senders, delivery, DLQ, bulk-jobs pages. |
| 10 Webhooks + suppression | Migration 005, `/webhooks/email/:provider` with per-provider verifier, idempotent event processing, suppression management. |
| 11 Notification handoff | Client module + docs; wiring once the Notification Service source is available. |
| 12 Legacy migration | Forgot-password OTP → critical queue; send modals → `/internal/emails` via a BFF `POST /api/email/send`; observation; legacy routes retained. |
| 13 Hardening | Load tests (bulk), security tests, throttling, retention job, secret rotation, PM2 configs, runbook, alerts. |
| Bulk phase (before high-volume use, after 4) | Migration 006, `/internal/emails/bulk*`, chunking, dedupe, suppression filter, throttled bulk worker, counts, cancellation, bulk archive/delete, template bulk-archive, BFF + UI + tests. |
