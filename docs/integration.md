# Integration: callers, Notification Service, migration stages

## 1. Caller identities

| Caller | Token env (service side) | Routes | Actor default |
|---|---|---|---|
| BFF | `INTERNAL_SERVICE_TOKEN` | `/internal/*`, `/api/email/*` | `USER` (BFF sets `X-Actor-Type`) |
| Notification Service | `INTERNAL_SERVICE_TOKEN_NOTIFICATION` (falls back to the BFF token when unset, V1) | `/internal/*` only | `SERVICE` |
| Scheduler / reconciliation (in-process) | none (in-process) | — | `SCHEDULED_JOB` |
| Provider webhooks | provider signature | `/webhooks/email/:provider` | `WEBHOOK` |

## 2. Notification Service contract (Phase 11)

No Triostack Notification Service source exists in this workspace (see `phase-0-audit.md §H`). The contract below is
final; the client module will be delivered as `clients/emailServiceClient.js` (CommonJS, zero dependencies beyond
Node 20 `fetch`) so it can be dropped into that service when its repository is available.

```
POST {ASYNC_EMAIL_SERVICE_URL}/internal/emails
Authorization: Bearer <INTERNAL_SERVICE_TOKEN_NOTIFICATION>
X-Tenant-Id: <tenantId>
X-Organization-Id: <organizationId>
X-User-Id: <userId>            # only if the notification was triggered by a person
X-Actor-Type: SERVICE
X-Request-Id: <correlation id>
Idempotency-Key: notification-delivery:<notificationDeliveryId>
Content-Type: application/json

{
  "event_code": "lead.assigned",
  "template_code": "lead_assigned",
  "recipients": [{ "type": "to", "email": "agent@example.com", "name": "Agent" }],
  "data": { "lead_name": "…", "assigned_by": "…" },
  "priority": "transactional",
  "metadata": { "notification_id": 123, "channel": "EMAIL" }
}
→ 202 { "success": true, "data": { "email_id": 88019, "status": "QUEUED" } }
→ 200 + Idempotent-Replay: true on a retried delivery
→ 422 UNPROCESSABLE when the template requires a variable that is missing (the Notification Service must not retry)
→ 503 DEPENDENCY_UNAVAILABLE (retry with backoff)
```

The Notification Service keeps deciding who/why/channel; it never renders, never picks a provider, never touches SMTP.
Delivery status is available at `GET /internal/emails/:id` and, later, via an optional status callback (Phase 13).

Trio-CRM-On-Premise (Mongo) is **not** a valid caller as-is: its `tenantId` is an ObjectId. If it must integrate, a
mapping table from Mongo tenant → Triostack `tenant_id/organization_id` is required first; this is out of scope.

## 3. Legacy caller inventory & migration (Phase 12)

| # | Caller | Today | Target | Notes |
|---|---|---|---|---|
| 1 | Frontend `emailSend.service.js` → BFF `POST /api/emails/send` (lead/customer/document modals) | legacy sync send with `from` (+ optional password) and attachments | BFF `POST /api/email/send` → `/internal/emails` with `sender_identity_id`, `priority: transactional`, `classification: STANDARD`; attachments: Phase 12 adds `attachments[]` (base64 or upload reference, ≤ 10 MB) to the send API | UI switches sender picker from Gmail/Hostinger config rows to Email Service sender identities; Gmail/Hostinger storage services can be imported as provider configs by a one-off script (`scripts/import-smtp-configs.js`) with explicit tenant/org |
| 2 | BFF forgot-password OTP mail | legacy send from shared mailbox | `/internal/emails` on `email-critical` with a platform-scoped sender | Needs a platform-level sender identity: modelled explicitly as `scope_type = PLATFORM` provider config (Phase 12 migration), never tenant 1 |
| 3 | Any other service using `EMAIL_SERVICE_URL` | unknown (source not on disk) | inventory via env grep in each repo before Stage G | Blocker list kept in `docs/migration-log.md` |

Stages A–G from the report map to: A = Phases 1–4, B = Phase 5, C = Phases 6–9, D = Phase 12, E = Phase 11,
F = Phase 13 observation window (≥ 2 weeks), G = separate approval.

## 4. Permissions & navigation data (outside these repos)

- Permission codes are uploaded per software in the Admin Portal (Software → Permissions → Bulk upload). Phase 5 ships
  `permissions/email-permissions.csv` (Name, Code, Description) plus instructions; roles are then edited in the Admin Portal.
- Sidebar entries are Navigation Builder records in triostack-platform-service: parent "Communications" → suboptions
  "Email Templates" (`/crm/settings/communications/email/templates`), "Providers", "Senders", "Delivery", "DLQ",
  "Bulk Jobs". Phase 8 ships the exact rows in `docs/navigation.md`. Until they exist, the pages are reachable by URL and
  from the Company Settings → Communication tab cards.
