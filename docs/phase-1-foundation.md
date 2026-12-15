# Phase 1 — Service Foundation

Status: **COMPLETE — awaiting approval before Phase 2**
Service: `Desktop/service/asynchronous-email-service`, port `9120`.

Phase 1 delivers a production-shaped runtime with no email behaviour: configuration, PostgreSQL, Redis/BullMQ,
static-token authentication, trusted-scope parsing, correlation ids, structured redacted logging, health/readiness,
error envelope, graceful shutdown, Docker dependencies, migrations and tests. No route queues or sends anything.

## 1. Architecture implemented

```
src/
  server.js                 entrypoint: loadEnv -> logger -> shutdown controller -> role.start()
  app.js                    Express factory: requestId -> access log -> /health,/ready -> /internal (auth -> scope -> json) -> 404 -> error envelope
  config/env.js             zod-validated env (fail fast, values never echoed)
  config/database.js        pg Pool options
  config/redis.js           ioredis options (maxRetriesPerRequest:null, no keyPrefix), key() helper
  config/queues.js          queue names, job names, stable job ids, default job options, BullMQ prefix
  db/index.js               createDatabase(): query / withClient / withTransaction / ping / close
  db/migrate.js             up | status | down, schema_migrations(name, checksum, applied_at), advisory lock
  db/migrations/001_service_foundation.sql (+ .down.sql)
  queue/connection.js       managed ioredis connection (connect/ping/close)
  queue/queueFactory.js     registry of the 4 queues (init/ping/closeAll) — no enqueue helper yet
  queue/workerFactory.js    buildWorkerOptions/createWorker — not used by any role yet
  middleware/               requestId, requestContext, internalAuth, trustedScope, notFound, errorHandler
  validators/internalHeaders.js  BIGINT-as-string parsing of the trusted header contract
  services/readiness.service.js  bounded dependency probes
  controllers/health.controller.js, routes/health.routes.js, routes/internal.routes.js (GET /internal/context diagnostic)
  roles/api.role.js | outbox.role.js | worker.role.js | index.js
  logging/logger.js, logging/redaction.js
  errors/AppError.js, errors/errorCodes.js
  utils/constantTimeCompare.js, withTimeout.js, gracefulShutdown.js, pollingLoop.js
tests/unit/*.test.js  tests/integration/infrastructure.test.js  tests/support/
docker-compose.yml  ecosystem.config.js  eslint.config.js  .env.example
```

## 2. Startup roles (`PROCESS_ROLE`)

| Role | Boots | Fatal at boot | Non-fatal (reported by /ready) | Does |
|---|---|---|---|---|
| `email-api` | PostgreSQL ping, Redis connect, 4 queues, HTTP on `PORT` | DB unreachable | Redis/queues unreachable (outbox design: API must keep committing to PostgreSQL) | `/health`, `/ready`, `/internal/context` |
| `email-outbox` | PostgreSQL ping, Redis, queues, polling loop | DB unreachable | Redis | loop ticks every `EMAIL_OUTBOX_POLL_INTERVAL_MS`; tick is a no-op until Phase 3 (logs `outbox.idle` once) |
| `email-worker` | Redis, queues | — | Redis | registers **no** BullMQ Worker (`processorsRegistered: 0`); consumes nothing until Phase 3 |
| anything else | — | env validation rejects it before any connection | | |

Unknown role example:
```
Invalid environment configuration:
  - PROCESS_ROLE: must be one of: email-api, email-outbox, email-worker
```

## 3. Environment variables

See `.env.example` (commented). Required: `DATABASE_URL`, `REDIS_URL`, `INTERNAL_SERVICE_TOKEN` (≥16 chars),
`SECRET_ENCRYPTION_KEY` (64 hex). Optional: `INTERNAL_SERVICE_TOKEN_NOTIFICATION`. Defaults: `PORT=9120`,
`PROCESS_ROLE=email-api`, `REDIS_KEY_PREFIX=triostack:email`, `LOG_LEVEL=info`, HTTP/shutdown/readiness timeouts, and the
Phase 3+ tuning variables (`EMAIL_WORKER_CONCURRENCY`, `EMAIL_OUTBOX_*`, `EMAIL_RETRY_*`, `EMAIL_BULK_*`) which are
validated now and consumed later. `PORT=0` is allowed for ephemeral ports (tests).

Not added (deliberately): `EMAIL_QUEUE_PREFIX` — the BullMQ prefix **is** `REDIS_KEY_PREFIX`; a second knob would only
allow the two to disagree. No SMTP variables: provider credentials live in tenant/org-scoped encrypted rows from Phase 4.

## 4. Local Docker

```bash
cd Desktop/service/asynchronous-email-service
docker compose up -d                 # postgres:16 (5440), redis:7 (6390), mailpit (1025 smtp / 8025 ui)
docker compose ps
docker compose stop redis            # simulate outage -> /ready 503, /health 200
docker compose start redis
docker compose down                  # -v wipes volumes aes_pgdata / aes_redisdata
```

## 5. Database & migrations

```bash
npm run migrate            # apply pending  (001_service_foundation.sql)
npm run migrate:status     # JSON report: applied / pending / drift / missingFiles / outOfOrder (exit 2 on drift)
npm run migrate:down       # revert last using NNN_name.down.sql
```
Runner rules: ordered `NNN_name.sql`, one transaction per file (opt out with a first line `-- migrate: no-transaction`),
SHA-256 checksum stored per applied file (modified applied files are refused), advisory lock `726400101`, applied set must
be a prefix of the file list. Migration 001 creates only the `email_set_updated_at()` trigger function shared by every
later table; `schema_migrations` is managed by the runner.

## 6. Health / readiness

| Route | Auth | 200 | 503 |
|---|---|---|---|
| `GET /health` | none | `{ success, data:{ service, status:"healthy", processRole, version, uptimeSeconds } }` | never (liveness only) |
| `GET /ready` | none | `{ success, data:{ ready:true, checks:{ database, redis, queues } } }` | `{ success:false, error:{ code:"SERVICE_NOT_READY", message, requestId, checks } }` |

Each probe is bounded by `READINESS_CHECK_TIMEOUT_MS`; failure reasons go to the log (`readiness.failed`) only.

## 7. Security controls

- `Authorization: Bearer <token>` only (no query/body tokens); constant-time compare on SHA-256 digests of both values,
  every configured token compared on every request; generic 401 `UNAUTHENTICATED`; runs before scope, before JSON parsing.
- Trusted scope: `X-Tenant-Id`/`X-Organization-Id` required (403 `INVALID_INTERNAL_CONTEXT` with per-header details),
  BIGINT validated with `BigInt` and kept as strings; `X-User-Id` optional → `null`; `X-Software-Id`, `X-Actor-Type`,
  `X-Auth-Type`, `X-Permission-Mode`, `X-Permission-Codes`, `Idempotency-Key` validated when present. Body/query never
  consulted for scope.
- `req.internalContext` is frozen; `caller` = `bff` | `notification-service`.
- Helmet defaults, `x-powered-by` off, no CORS, `express.json` limit `HTTP_BODY_LIMIT` (413 → `PAYLOAD_TOO_LARGE`,
  malformed → 400 `VALIDATION_ERROR`), `server.requestTimeout`/`headersTimeout`.
- Logging redacts by key fragment (authorization, password, token, secret, apikey, credential, cookie, *url, dsn,
  encryptionkey…) and by value pattern (`Bearer …`, `scheme://user:pw@`); env validation errors never print values.
- Errors: `{ success:false, error:{ code, message, details?, requestId } }`; stack/SQL/connection strings never leave the process.

## 8. Testing

```bash
npm test                                     # 62 unit tests, no infrastructure
INTEGRATION_TESTS=1 DATABASE_URL=postgres://triostack:triostack@127.0.0.1:5440/triostack_email \
REDIS_URL=redis://127.0.0.1:6390 npm run test:integration     # 6 tests against Docker
npm run lint
```
Coverage map (spec §24): A env → `env.test.js`; B auth → `auth.test.js`; C scope → `scope.test.js`; D request id, E
health, F ready, G errors → `http.test.js`; H shutdown → `shutdown.test.js`; migrations → `migrate.test.js`; queue/redis
factories → `queue.test.js`; roles → `roles.test.js`; real DB/Redis/BullMQ + role boot/shutdown → `integration/infrastructure.test.js`.

## 9. Shutdown behaviour

`SIGTERM`/`SIGINT` → `createShutdownController.shutdown()`: closers run sequentially in registration order
`http-server → (outbox-loop) → queues → redis → database → logger`, bounded by `SHUTDOWN_TIMEOUT_MS` (exit 1 on timeout
or any failed step, else 0). A second signal is logged as `shutdown.duplicate-signal` and ignored. `unhandledRejection` /
`uncaughtException` trigger the same path with exit 1. PM2 `kill_timeout` is 20 s (> 15 s default).

Windows note: `kill <pid>` from a shell terminates a Node process without delivering SIGTERM; the ordered sequence is
verified by the integration test and the unit tests instead. On Linux/PM2 the signal path is the real one.

## 10. Known limitations

- `GET /internal/context` is a diagnostic echo of the parsed context; it will be kept but is not a business API.
- Readiness does not yet check migration state (planned once Phase 2 adds tables the API depends on).
- The worker role opens no PostgreSQL pool yet (Phase 3 adds it with the processors).
- No metrics endpoint (Phase 13).

## 11. Phase 2 handoff

Phase 2 (persistence + send API) builds on: `db.withTransaction` (message + recipients + outbox in one commit),
`trustedScope` → `req.internalContext` (tenant/org/nullable user/actor/idempotency key), `config/queues.js`
(`PRIORITY_TO_QUEUE`, `buildJobId.email`), migration runner (`002_core_messages.sql` per `database.md`), the error
envelope (`VALIDATION_ERROR`, `CONFLICT`, `IDEMPOTENCY_CONFLICT`, `UNPROCESSABLE` to be added to `errorCodes.js`), and the
`/internal` router (auth+scope already applied). Nothing in Phase 2 touches Redis: rows land in `email_outbox` as
`PENDING`; publishing is Phase 3.
