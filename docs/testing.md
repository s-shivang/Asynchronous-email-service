# Testing Guide

All tests use Node.js's built-in test runner (`node:test`) and `node:assert/strict`. No third-party test framework is required.

## 1. Unit Tests (`npm test`)

Unit tests run completely in memory (mocked repositories/adapters/Redis) with zero external infrastructure required:

```bash
npm test
```

Key areas verified by unit tests (`tests/unit/*.test.js`):
- Internal authentication & constant-time bearer verification (`auth.test.js`)
- Trusted tenant/organization/user header validation & isolation rules (`scope.test.js`)
- Environment validation (`env.test.js`)
- Queue names, deterministic BullMQ job IDs, and job payload validation (`queue.test.js`, `emailJobPayload.test.js`)
- Single-send Zod validation, strict rejection of legacy fields, recipient deduplication, canonical idempotency hashing (`emailRequest.test.js`)
- Template variable schema validation, HTML escaping compiler, deterministic preview/send renderer, template CRUD & safe delete (`templateVariables.test.js`, `templateCompiler.test.js`, `templateRenderer.test.js`, `template.service.test.js`)
- Centralized SMTP config & Nodemailer transport/adapter error normalization (`smtpConfig.test.js`, `smtpAdapter.test.js`, `smtpErrorNormalizer.test.js`)
- Executor state guards, caller revalidation, global SMTP rate limiting (`smtpEmailExecutor.test.js`, `smtpRateLimit.service.test.js`)
- Retry classification, backoff schedule with jitter, worker processing, delivery attempt transactions, DLQ redrive for `RAW` and `TEMPLATE` modes, crash reconciliation (`retryClassifier.test.js`, `retryPolicy.test.js`, `emailWorker.service.test.js`, `deliveryAttempt.service.test.js`, `dlqAdmin.service.test.js`, `reconciliation.service.test.js`)
- Route caller fail-closed structural guard (`internalRouteCapabilities.test.js`)

## 2. Integration Tests (`npm run test:integration`)

Integration tests exercise the **real** PostgreSQL 16/18 database, **real** Redis + BullMQ queues, and **real** Mailpit SMTP server.

1. Start Docker dependencies:
   ```bash
   docker compose up -d
   ```
2. Apply migrations (safe on local disposable DB):
   ```bash
   npm run migrate
   ```
3. Run the integration suite (`--test-concurrency=1` runs files sequentially against shared Docker state):
   ```bash
   INTEGRATION_TESTS=1 npm run test:integration
   ```
   (On Windows PowerShell: `$env:INTEGRATION_TESTS='1'; npm run test:integration`)

## 3. Linting (`npm run lint`)

```bash
npm run lint
```

Runs ESLint across `src/` and `tests/` and passes with zero errors and zero warnings.
