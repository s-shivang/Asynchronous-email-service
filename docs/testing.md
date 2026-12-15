# Testing Strategy & Acceptance Matrix

## Tooling
- Service: Jest 29 + supertest (peer convention). `npm test` = unit (fake repositories/queue, no infra);
  `npm run test:integration` = against Docker Postgres + Redis + Mailpit (`docker compose up -d`), `npm run test:all`.
- BFF: `node --test tests/asyncEmailProxy.test.js` (fake downstream HTTP server).
- Frontend: `npm run build && npm run lint && npm run check:architecture` (no unit runner configured in the repo).
- Load: `scripts/load/bulk-send.js` (autocannon-free, plain Node) in Phase 13.

## Acceptance matrix (report §43) → test file → phase

| Area | Check | Test | Phase |
|---|---|---|---|
| Auth | missing / invalid static token rejected (401, before scope) | `tests/unit/middleware.auth.test.js` | 1 |
| Scope | missing tenant / organization rejected (403) | `tests/unit/middleware.scope.test.js` | 1 |
| Scope | user_id omitted accepted; persisted NULL; no fake user/tenant/org rows | `tests/integration/send.nullable-user.test.js` | 2 |
| Isolation | tenant A cannot read tenant B message / template / provider / suppression / DLQ (404) | `tests/integration/isolation.test.js` (extended each phase) | 2,4,6,7,10 |
| BFF | browser `X-Tenant-Id`/`X-Organization-Id` ignored; `req.access` wins; token never in response; frontend has no service URL (grep) | `bff/tests/asyncEmailProxy.test.js`, `scripts/check-frontend-secrets.sh` | 5, 8 |
| Idempotency | same send key → replay, no duplicate; same bulk key → one job; different payload → 409 | `tests/integration/idempotency.test.js` | 2, Bulk |
| Outbox | Redis down after commit → row PENDING, API still 202; publisher drains after Redis returns | `tests/integration/outbox.redis-outage.test.js` (stops the redis container) | 3 |
| Worker | crash mid-send → job re-delivered, DB status re-checked, no duplicate provider call for ACCEPTED rows; stable job ids dedupe | `tests/integration/worker.crash.test.js` | 3 |
| Retry | temporary failure retries; schedule 30s/2m/10m/30m/2h with jitter; max 6; permanent → no loop; terminal → DLQ row | `tests/unit/retry.classifier.test.js`, `tests/unit/backoff.test.js`, `tests/integration/retry.flow.test.js` (fake clock) | 3 |
| Ambiguous | provider timeout after DATA → `DELIVERY_UNKNOWN`, never auto-resent | `tests/unit/smtp.adapter.ambiguous.test.js` | 4 |
| SMTP | sends go through adapter; provider config required; send payload with `password` → 400 | `tests/integration/smtp.mailpit.test.js`, `tests/unit/send.schema.test.js` | 4 |
| Templates | preview and send share renderer (same module, snapshot equality); missing required variable → 422; published version immutable (trigger); rollback; message references exact version | `tests/unit/renderer.test.js`, `tests/integration/template.lifecycle.test.js` | 7 |
| Bulk | dedupe; chunking (payload = ids only, ≤ chunk size); throttling respected (limiter); failed chunk retry skips ACCEPTED recipients; cancellation stops unsent only; counts reconcile; mixed-tenant ids → 400; bulk delete keeps attempts/webhooks; published template history kept; user_id NULL bulk works | `tests/integration/bulk.*.test.js` | Bulk |
| Webhook | duplicate event → single transition; out-of-order (DELIVERED before ACCEPTED) → monotonic status; bad signature → 401 | `tests/integration/webhook.test.js` | 10 |
| Notification | contract client sends tenant/org, omits user, idempotent on retry | `clients/emailServiceClient.test.js` | 11 |

Each phase report lists the subset that passed, with raw output.
