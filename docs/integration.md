# Internal Service Integration Model

This service operates strictly as an **internal microservice** behind the application's Backend-for-Frontend (BFF) layer. Untrusted browser clients never communicate directly with this service.

## Authentication Boundary

- Middleware: `createInternalAuth` (`src/middleware/internalAuth.middleware.js`)
- Mechanism: Static `Authorization: Bearer <INTERNAL_SERVICE_TOKEN>` verified using `constantTimeCompare` (`src/utils/constantTimeCompare.js`) to avoid timing side-channels.
- Caller identity: A valid token assigns `req.internalCaller = "bff"`.
- Route guard: Every `/internal/*` route explicitly enforces `requireCaller("bff")` (`src/middleware/requireCaller.middleware.js`), verified structurally by `tests/unit/internalRouteCapabilities.test.js`.
- Authentication always executes **before** scope validation (`src/app.js`). Invalid/missing tokens return `401 UNAUTHENTICATED` identically so invalid callers cannot probe tenant IDs.

## Trusted Context Headers

Once authenticated as `"bff"`, `trustedScope` (`src/middleware/trustedScope.middleware.js`) validates required scope headers (`src/validators/internalHeaders.js`):

| Header | Required | Validation Rule | Purpose |
|---|---|---|---|
| `X-Tenant-Id` | Yes | Positive integer string | Isolates all tenant data |
| `X-Organization-Id` | Yes | Positive integer string | Isolates organization data within tenant |
| `X-User-Id` | No | Positive integer string | Audit trail for acting user |
| `X-Actor-Type` | No | `USER`, `SERVICE`, `SYSTEM`, `SCHEDULED_JOB`, `WEBHOOK` | Defaults to `USER` if `X-User-Id` is sent, else `SERVICE` |
| `X-Software-Id` | No | Positive integer string | Optional client application ID |
| `X-Request-Id` | No | Correlation string | Auto-generated UUID if omitted |
| `Idempotency-Key` | Yes on `POST /internal/emails` and `POST /internal/templates/:id/test-send` | 1–255 chars | Deduplicates retried requests |

## Removed Caller Identities

In the simplified portfolio architecture, `INTERNAL_SERVICE_TOKEN_NOTIFICATION`, `INTERNAL_SERVICE_TOKEN_IDENTITY`, and platform-wide (`tenant_id IS NULL`) calls were removed. Only the BFF caller (`INTERNAL_SERVICE_TOKEN`) is supported, and every email/template/bulk operation requires both a valid tenant ID and organization ID.
