# BFF Integration & Contract Change Report

This document summarizes the HTTP contract expected between the trusted BFF layer and this simplified Email Delivery Service, including breaking changes introduced by removing enterprise features.

## Required BFF Headers

Every `/internal/*` call from the BFF must supply:
- `Authorization: Bearer <INTERNAL_SERVICE_TOKEN>`
- `X-Tenant-Id: <positive integer>`
- `X-Organization-Id: <positive integer>`
- Optional audit context: `X-User-Id`, `X-Actor-Type`, `X-Software-Id`, `X-Request-Id`
- Required on send & test-send: `Idempotency-Key`

The BFF **must derive `X-Tenant-Id` and `X-Organization-Id` from its own verified user session**, never trusting tenant/organization IDs supplied directly in an untrusted frontend request body.

## Retained API Endpoints

- `GET /health`, `GET /ready`
- `GET /internal/context` (non-production diagnostic helper)
- `POST /internal/emails`, `GET /internal/emails`, `GET /internal/emails/:id`, `GET /internal/emails/:id/attempts`, `GET /internal/emails/:id/transitions`, `POST /internal/emails/:id/cancel`
- `GET /internal/dlq`, `GET /internal/dlq/:id`, `POST /internal/dlq/:id/redrive`
- `GET /internal/outbox`, `GET /internal/outbox/:id`, `POST /internal/outbox/:id/retry`
- `GET /internal/email-delivery/summary`
- `POST /internal/templates`, `GET /internal/templates`, `GET /internal/templates/:id`, `PATCH /internal/templates/:id`, `DELETE /internal/templates/:id`, `POST /internal/templates/:id/archive`, `POST /internal/templates/:id/preview`, `POST /internal/templates/:id/test-send`
- `POST /internal/bulk-jobs`, `GET /internal/bulk-jobs`, `GET /internal/bulk-jobs/:id`, `POST /internal/bulk-jobs/:id/recipients`, `POST /internal/bulk-jobs/:id/finalize`, `POST /internal/bulk-jobs/:id/cancel`

## Breaking API Contract Changes for BFF

The BFF must be updated for these intentional removals:

1. **Single Service Token:** `INTERNAL_SERVICE_TOKEN_NOTIFICATION` was removed; all callers must authenticate with `INTERNAL_SERVICE_TOKEN` (`"bff"`).
2. **Removed Fields on `POST /internal/emails` & `POST /internal/bulk-jobs`:**
   - Do **not** send `sender_identity_id`, `provider_config_id`, or `attachments` — strict Zod validation rejects them with `400 VALIDATION_ERROR`.
   - Sender identity (`From`) is configured centrally via `SMTP_FROM_EMAIL` and `SMTP_FROM_NAME`.
3. **Removed Routes (now `404`):**
   - `/internal/providers/*` (multi-provider CRUD)
   - `/internal/senders/*` (sender identity CRUD)
   - `/internal/layouts/*` (template layout designer)
   - `/internal/webhook-events/*` & `/webhooks/*` (webhook ingestion & inspection)
   - `/internal/suppressions/*` (suppression list CRUD)
   - `/internal/attachments/*` (document attachment inspection)
   - `/internal/platform/emails/*` (platform/system-wide emails)
4. **Simplified Template Contract:**
   - `scope_type` only allows `TENANT` or `ORGANIZATION` (no `PLATFORM`).
   - Template content (`subject_template`, `html_template`, `text_template`, `variable_schema`, `sample_data`) is stored directly on the template resource rather than separate `/versions`, `/publish`, or `/rollback` endpoints.
   - `DELETE /internal/templates/:id` deletes unused templates cleanly (`409` if referenced by an active bulk job).
   - `POST /internal/templates/:id/test-send` no longer accepts `version_id`, `sender_identity_id`, or `provider_config_id`.
5. **Simplified Email & Summary Statuses:**
   - Removed statuses: `DELIVERED`, `PARTIALLY_DELIVERED`, `BOUNCED`, `COMPLAINED`, `SUPPRESSED` (and recipient `UNKNOWN`).
   - `POST /internal/emails/:id` and `GET /internal/email-delivery/summary` report `queued`, `processing`, `retry_wait`, `accepted`, `failed_terminal`, `cancelled`, `delivery_unknown`, and `open_dlq`.
6. **DLQ Redrive Support:**
   - `POST /internal/dlq/:id/redrive` now supports both `RAW` and `TEMPLATE` emails using the frozen acceptance-time snapshot (`422` if a legacy message lacks rendered content).
