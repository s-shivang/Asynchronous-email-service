# Portfolio Simplification Refactor Report

## 1. Objective

Transform the enterprise multi-provider Email Delivery Service into a focused, interview-ready backend portfolio project using **Node.js, Express, PostgreSQL, Redis, BullMQ, and Nodemailer**, removing complex enterprise subsystems while keeping core distributed-systems patterns intact.

---

## 2. Before vs. After Architecture

### Before (Enterprise Version)
- Multi-provider registry (`provider.registry.js`, SMTP + Resend API adapters) with DB-stored encrypted provider configs, keyrings, key rotation scripts, destination port policies, and per-provider DB/Redis concurrency semaphores.
- Sender identity CRUD (`/internal/senders`) and platform-wide (`scope_type = 'PLATFORM'`) system email & template scopes with multiple caller tokens (`INTERNAL_SERVICE_TOKEN` + `INTERNAL_SERVICE_TOKEN_NOTIFICATION`).
- Versioned templates (`email_template_versions`) with publish/rollback lifecycles, block-based `designer_schema` rendering (`blockRenderer.js`), and reusable header/footer layouts (`email_layouts`).
- External HTTP document storage attachments (`src/storage/`, `email_attachments`), inbound provider webhook ingestion/workers (`email-webhook-processor`), and suppression lists (`email_suppressions`).

### After (Simplified Portfolio Version)
- **Single Centralized SMTP Provider:** Configured strictly from validated server environment variables (`SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM_EMAIL`, `SMTP_FROM_NAME`) via Nodemailer (`src/providers/smtp/`). Client sender/provider overrides are rejected.
- **5 Focused Runtime Roles:** `email-api`, `email-outbox`, `email-worker`, `email-bulk-worker`, and `email-reconciliation` (`email-webhook-processor` removed).
- **Single BFF Internal Caller:** `INTERNAL_SERVICE_TOKEN` (`"bff"`) with mandatory `X-Tenant-Id` and `X-Organization-Id` scoping everywhere (`PLATFORM` scope and `INTERNAL_SERVICE_TOKEN_NOTIFICATION` removed).
- **Simple Templates + Immutable Snapshots:** Single-version `email_templates` CRUD (`TENANT` / `ORGANIZATION`) with `{{variable}}` HTML-escaped substitution, preview, test-send, and safe delete. Acceptance-time rendering freezes content on `email_messages`, enabling both `RAW` and `TEMPLATE` DLQ redrive.
- **Global Cross-Worker SMTP Rate Limit:** Simple Redis Lua token bucket (`smtpRateLimit.service.js`) replacing complex per-provider DB throttling.

---

## 3. Repository File Counts (Before -> After)

| Directory | Before | After | Change |
|---|---:|---:|---:|
| `src/` | 208 | 140 | -68 files |
| `tests/` | 71 | 48 | -23 files |
| `docs/` | 19 | 13 | -6 files (replaced phase docs with 4 study guides + baseline SQL) |
| `scripts/` | 2 | 1 | -1 file (`seed-mailpit-provider.js` removed) |

---

## 4. Deleted Modules & Subsystems

- **Resend Provider:** `src/providers/resend/*`
- **Multi-provider & Senders:** `src/providers/{provider.registry,providerConfigKit.registry,provider.interface}.js`, `src/providers/smtp/smtp.configKit.js`, `src/routes/{internalProvider,internalSender}.routes.js`, `src/controllers/{internalProvider,internalSender}.controller.js`, `src/services/{providerConfig,providerSelection,providerThrottle,senderIdentity}.service.js`, `src/repositories/{providerCatalog,providerConfig,senderIdentity}.repository.js`, `src/validators/{providerRequest,senderRequest}.js`
- **Webhooks & Suppressions:** `src/webhooks/*`, `src/routes/{webhookIngestion,internalWebhookEvent,internalSuppression}.routes.js`, `src/controllers/{webhookIngestion,internalWebhookEvent,internalSuppression}.controller.js`, `src/services/{webhookIngestion,webhookProcessor,webhookEventAdmin,suppression}.service.js`, `src/repositories/{webhookEvent,suppression}.repository.js`, `src/validators/{webhookEventAdminRequest,suppressionRequest}.js`, `src/roles/webhookProcessor.role.js`
- **Attachments & Document Storage:** `src/storage/*`, `src/routes/internalAttachment.routes.js`, `src/controllers/internalAttachment.controller.js`, `src/services/{attachmentResolution,attachmentAdmin}.service.js`, `src/repositories/attachment.repository.js`, `src/utils/filenameSanitizer.js`
- **Platform Emails:** `src/routes/internalPlatformEmail.routes.js`, `src/controllers/internalPlatformEmail.controller.js`, `src/services/platformEmailAcceptance.service.js`, `src/validators/platformEmailRequest.js`, `src/middleware/platformScope.middleware.js`
- **Template Versioning & Layouts:** `src/routes/internalLayout.routes.js`, `src/controllers/internalLayout.controller.js`, `src/services/layout.service.js`, `src/repositories/{layout,templateVersion}.repository.js`, `src/validators/layoutRequest.js`, `src/templates/{designerSchema,blockRenderer,templateValidator}.js`
- **Encryption Key Rotation & Destination Policy:** `src/security/*` (`credentialEncryption.js`, `encryptionKeyring.js`, `rotateEncryptionKeys.js`, `secretFingerprint.js`, `smtpDestinationPolicy.js`)
- **Obsolete Script & Docs:** `scripts/seed-mailpit-provider.js`, `docs/phase-*.md`, `docs/calculation.md`

---

## 5. Database Schema Changes (`017_simplify_portfolio_schema.sql`)

- Preserved migrations `001`–`016` intact and added forward migration `017_simplify_portfolio_schema.sql` (+ `.down.sql`), reducing `email_*` tables from **19 to 11**.
- Dropped `email_provider_catalog`, `email_provider_configs`, `email_sender_identities`, `email_webhook_events`, `email_suppressions`, `email_attachments`, `email_layouts`, and `email_template_versions`.
- Preserved published/draft template content onto `email_templates` before dropping `email_template_versions`.
- Deleted `PLATFORM`-scoped rows (`tenant_id IS NULL`) and restored `NOT NULL` constraints on `tenant_id` and `organization_id`.
- Mapped historical statuses honestly: `DELIVERED` / `PARTIALLY_DELIVERED` -> `ACCEPTED`, `BOUNCED` / `COMPLAINED` / `SUPPRESSED` -> `FAILED_TERMINAL` (`email_messages`) / `FAILED` (`email_recipients`).
- Provided standalone clean DDL in [docs/schema-baseline.sql](file:///c:/Users/ptssh/Desktop/Email-delivery-system/docs/schema-baseline.sql).

---

## 6. Dependencies Changes (`package.json`)

- All core dependencies retained (`bullmq`, `dotenv`, `express`, `helmet`, `ioredis`, `nodemailer`, `pg`, `zod`, `eslint`, `@eslint/js`). Note: Resend integration already used Node's built-in `fetch`, so no external SDK dependency existed to uninstall; unused `start:webhooks` script was removed and replaced with `start:api`, `start:outbox`, `start:worker`, `start:bulk-worker`, and `start:reconciliation`.

---

## 7. API & BFF Contract Changes

- **Removed Endpoints (return `404`):** `/internal/providers/*`, `/internal/senders/*`, `/internal/layouts/*`, `/internal/webhook-events/*`, `/webhooks/*`, `/internal/suppressions/*`, `/internal/attachments/*`, `/internal/platform/emails/*`, plus template `/versions`, `/publish`, `/rollback`.
- **Added Endpoints:** `DELETE /internal/templates/:id` (blocked with `409` if referenced by an active bulk job).
- **Updated Request Contracts:**
  - `POST /internal/emails` & `POST /internal/bulk-jobs` strictly reject `sender_identity_id`, `provider_config_id`, and `attachments` (`400 VALIDATION_ERROR`).
  - `POST /internal/templates` & `PATCH /internal/templates/:id` accept `subject_template`, `html_template`, `text_template`, `variable_schema`, `sample_data` directly (`scope_type` restricted to `TENANT` | `ORGANIZATION`).
  - `POST /internal/dlq/:id/redrive` now supports both `RAW` and `TEMPLATE` emails using frozen acceptance snapshots.
  - Auth simplified to single BFF bearer token (`INTERNAL_SERVICE_TOKEN`); `INTERNAL_SERVICE_TOKEN_NOTIFICATION` removed.

---

## 8. Test & Lint Execution Summary

| Check | Before | After | Notes |
|---|---|---|---|
| Unit Tests (`npm test`) | 486 passed | 265 passed (0 failed) | Difference reflects intentional removal of deleted-feature tests (Resend, webhooks, suppressions, attachments, layouts, versions, platform, encryption, multi-provider) plus new tests for global SMTP throttle & simplified templates |
| Integration Tests (`npm run test:integration`) | Infrastructure-dependent | 94 passed (0 failed) | Executed against real Docker PostgreSQL 18, Redis 7, and Mailpit (covers migrations `001`–`017`, SMTP delivery, retries, DLQ `RAW` + `TEMPLATE` redrive, bulk pipeline, immutable template snapshots, crash reconciliation, rate limiting) |
| Linter (`npm run lint`) | 25 problems (19 errors, 6 warnings) | 0 errors, 0 warnings | Clean pass across `src/` and `tests/` |

---

## 9. Design Trade-offs & Remaining Limitations

- **Honest Status Boundary:** Because webhooks and bounce handling were removed, SMTP `250 OK` marks messages `ACCEPTED` rather than `DELIVERED`. Bounce management would require re-adding provider webhooks.
- **Ambiguous Crash Window:** If `email-worker` crashes *after* calling `markSubmissionStartedInScope` but before recording the result, `email-reconciliation` safely moves the email to `DELIVERY_UNKNOWN` instead of blindly duplicating a sent email.
- **Single Centralized Sender:** All organizations send from `SMTP_FROM_EMAIL` / `SMTP_FROM_NAME`. Per-organization custom domains would require DKIM/SPF verification and sender identity tables.
