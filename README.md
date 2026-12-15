# Asynchronous Email Delivery Service

A simplified, production-inspired asynchronous email delivery microservice built with **Node.js**, **Express.js**, **PostgreSQL**, **Redis**, **BullMQ**, and **Nodemailer**. Designed as an internal backend microservice behind a trusted **BFF (Backend-for-Frontend)** layer with strict multi-tenant and organization-level data isolation.

---

## Problem Statement

Sending emails synchronously inside an HTTP API request is brittle: an SMTP server outage or slow network handshake blocks user requests, transient errors drop emails, and duplicate client retries send the same email twice.

This service solves those problems by separating **durable email acceptance** (PostgreSQL transaction) from **asynchronous email delivery** (Transactional Outbox + Redis/BullMQ workers + centralized Nodemailer SMTP), while enforcing tenant/organization scoping, idempotency, retry backoff, Dead Letter Queue (DLQ) recovery, and crash reconciliation.

---

## Core Features

- **Multi-tenancy & Organization Isolation:** Every query, write, template resolution, bulk job, and admin action is scoped by trusted `X-Tenant-Id` and `X-Organization-Id` headers validated from the BFF.
- **Trusted BFF Internal Auth:** Static bearer token (`INTERNAL_SERVICE_TOKEN`) verified with constant-time comparison (`src/utils/constantTimeCompare.js`); untrusted browsers never call this service directly.
- **Transactional Outbox Pattern:** Accepting an email atomically writes to `email_messages`, `email_recipients`, `email_status_transitions`, `email_idempotency_keys`, and `email_outbox` in one PostgreSQL transaction (`src/services/emailAcceptance.service.js`).
- **PostgreSQL-Authoritative Execution:** Redis and BullMQ are used for queueing and rate limiting only; PostgreSQL holds authoritative state so a Redis outage never loses accepted emails.
- **Idempotency & Concurrency Control:** `Idempotency-Key` with SHA-256 canonical request hashing prevents duplicate emails and rejects payload conflicts with HTTP `409 IDEMPOTENCY_CONFLICT`.
- **Single Centralized SMTP Provider:** Uses Nodemailer configured exclusively via environment variables (`SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM_EMAIL`, `SMTP_FROM_NAME`) — rejecting client-supplied sender or provider overrides.
- **Retry with Exponential Backoff & Jitter:** Configurable retry schedule (`SCHEDULE_MS` + jitter) distinguishes transient (`RETRYABLE`), permanent (`PERMANENT`), policy (`POLICY`), and ambiguous (`AMBIGUOUS`) failures.
- **Safe Ambiguous Failure Handling:** Recording `submission_started_at` immediately before SMTP invocation prevents blind retries when a worker crashes mid-send (`DELIVERY_UNKNOWN`).
- **Dead Letter Queue (DLQ) & Safe Redrive:** Terminal failures create `OPEN` DLQ entries; operators can redrive both `RAW` and `TEMPLATE` emails using the frozen acceptance-time rendered snapshot.
- **Simple Templates & Frozen Snapshots:** Single-version `email_templates` (`TENANT` or `ORGANIZATION` scoped) with HTML-escaped `{{variable}}` substitution, schema validation, preview, test-send, and safe delete. Rendering at acceptance freezes `subject`, `rendered_html`, and `rendered_text` onto `email_messages`.
- **Bulk Email Jobs:** Streaming/chunked bulk campaigns (`email_bulk_jobs`, `email_bulk_chunks`, `email_bulk_recipients`) routed through the same `emailAcceptance.service.js` pipeline on the lower-priority `email-bulk` queue.
- **Two-Layer Redis Rate Limiting (Fail-Open):** Per-(tenant, organization) admission throttle on `email-api` and a global cross-worker SMTP throughput limiter on `email-worker`.
- **Independent Runtime Roles & Graceful Shutdown:** Five runnable roles (`email-api`, `email-outbox`, `email-worker`, `email-bulk-worker`, `email-reconciliation`) with `/health`, `/ready`, and ordered shutdown.

---

## Technology Stack

| Layer | Technology | Purpose |
|---|---|---|
| Runtime & HTTP | Node.js (>=20), Express.js, Helmet | Internal HTTP API & background role runner |
| Validation & Config | Zod | Env var validation (`src/config/env.js`) & request schemas |
| Primary Database | PostgreSQL (`pg`) | Authoritative state, idempotency, transactional outbox, templates, DLQ |
| Queue & Rate Limiting | Redis (`ioredis`), BullMQ | Priority queues (`email-critical`, `email-transactional`, `email-bulk`, `email-bulk-chunks`) & Lua token buckets |
| Email Transport | Nodemailer | Centralized SMTP delivery (Mailpit locally) |
| Testing & Linting | `node:test`, `eslint` | Zero-external-runner test suite & static analysis |

---

## Architecture

```mermaid
flowchart LR
    Client["Client / Browser"] --> BFF["Trusted BFF Layer"]
    BFF -->|"Bearer INTERNAL_SERVICE_TOKEN + X-Tenant-Id + X-Organization-Id"| API["email-api (Express)"]

    subgraph PG["PostgreSQL (Authoritative Store)"]
        MSG["email_messages + email_recipients"]
        IDEM["email_idempotency_keys"]
        OUT["email_outbox (PENDING)"]
        HIST["email_delivery_attempts + email_status_transitions"]
        DLQ["email_dlq_entries"]
    end

    API -->|"Single Transaction"| PG
    OUTBOX["email-outbox (Poller)"] -->|"Claim PENDING"| PG
    OUTBOX -->|"Enqueue Job ID"| REDIS["Redis / BullMQ Queues"]
    REDIS --> WORKER["email-worker"]
    WORKER -->|"Consume Global Token"| REDIS
    WORKER -->|"Send via Nodemailer"| SMTP["Centralized SMTP Server (Mailpit in dev)"]
    WORKER -->|"Atomic Outcome Update"| PG
    REC["email-reconciliation"] -->|"Recover Stale Rows & Expired Keys"| PG
```

---

## Folder Structure

```text
├── docker-compose.yml          # PostgreSQL 16, Redis 7, and Mailpit for local dev
├── ecosystem.config.js         # PM2 process config for all 5 runtime roles
├── package.json                # Scripts (start:*, test, test:integration, lint, migrate)
├── docs/
│   ├── README.md               # Documentation index
│   ├── architecture.md         # Architecture, states, outbox, retries, security
│   ├── api.md                  # Internal REST endpoints & request/response examples
│   ├── database.md             # Database tables, constraints & migration guide
│   ├── bff-integration-report.md # BFF header contract & breaking changes from simplification
│   ├── docker.md               # Local Docker Compose dependencies & Mailpit guide
│   ├── integration.md          # Caller auth model & integration details
│   ├── testing.md              # Unit & integration testing matrix
│   ├── schema-baseline.sql     # Clean baseline DDL for fresh installations
│   ├── LEARNING_ROADMAP.md     # Beginner concept-by-concept learning path
│   ├── CODE_WALKTHROUGH.md     # Step-by-step code trace for key scenarios
│   ├── INTERVIEW_GUIDE.md      # 30+ interview Q&As tied to actual functions/files
│   └── REFACTOR_REPORT.md      # Simplification summary & before/after comparison
├── scripts/
│   └── seed-dev-templates.js   # Seeds sample dev templates into PostgreSQL
├── src/
│   ├── app.js                  # Express middleware & route mounting
│   ├── server.js               # Entry point selecting role from PROCESS_ROLE
│   ├── config/                 # env.js, database.js, redis.js, queues.js
│   ├── controllers/            # Thin HTTP request/response handlers
│   ├── db/                     # pg pool wrapper, migrate.js runner, migrations/001..017
│   ├── errors/                 # AppError.js & errorCodes.js
│   ├── execution/              # smtpEmailExecutor.js & emailExecutor.interface.js
│   ├── logging/                # Structured JSON logger & automatic PII/secret redaction
│   ├── middleware/             # internalAuth, requireCaller, trustedScope, validate, errorHandler
│   ├── providers/              # Centralized Nodemailer SMTP config, transport, adapter & error normalizer
│   ├── queue/                  # Redis connection, BullMQ Queue & Worker factories
│   ├── repositories/           # SQL queries cleanly separated from business logic
│   ├── retry/                  # retryClassifier.js, retryPolicy.js, retrySchedule.js
│   ├── roles/                  # 5 runtime roles (api, outbox, worker, bulkWorker, reconciliation)
│   ├── routes/                 # Express routers under /health, /ready, /internal/*
│   ├── services/               # Acceptance, outbox publisher, worker, attempts, DLQ, templates, bulk, reconciliation
│   ├── templates/              # Compiler, variable validator, renderer, scope resolver
│   ├── utils/                  # Canonical JSON, constant-time compare, email parsing, shutdown, HTML check
│   └── validators/             # Zod request & internal header schemas
└── tests/
    ├── support/                # Test app & env builders
    ├── unit/                   # Fast isolated unit tests (no DB/Redis required)
    └── integration/            # End-to-end tests against Docker Postgres, Redis & Mailpit
```

---

## Database Schema Overview

After applying migrations `001` through `017` (or initializing a fresh DB with [docs/schema-baseline.sql](file:///c:/Users/ptssh/Desktop/Email-delivery-system/docs/schema-baseline.sql)), the database has **11 core `email_*` tables**:

- `email_templates` — Tenant- and organization-scoped templates (`subject_template`, `html_template`, `text_template`, `variable_schema`, `sample_data`).
- `email_messages` — Authoritative email records (`QUEUED`, `PROCESSING`, `RETRY_WAIT`, `ACCEPTED`, `FAILED_TERMINAL`, `CANCELLED`, `DELIVERY_UNKNOWN`) with frozen `subject`, `rendered_html`, and `rendered_text`.
- `email_recipients` — Normalized recipients (`TO`, `CC`, `BCC`) and per-recipient status (`PENDING`, `ACCEPTED`, `FAILED`, `CANCELLED`).
- `email_idempotency_keys` — Stores `(tenant_id, organization_id, idempotency_key)` with SHA-256 `request_hash` and expiry.
- `email_outbox` — Transactional outbox rows (`PENDING`, `PUBLISHED`, `CANCELLED`, `PUBLISH_FAILED`) linking commits to BullMQ job IDs.
- `email_delivery_attempts` — Immutable record of each SMTP attempt (`attempt_no`, `result`, `error_class`, `error_code`, `provider_message_id`).
- `email_status_transitions` — Append-only audit log of every status transition.
- `email_dlq_entries` — Failed terminal messages awaiting operator inspection or redrive (`OPEN`, `REDRIVEN`, `RESOLVED`).
- `email_bulk_jobs`, `email_bulk_chunks`, `email_bulk_recipients` — Batch campaign tracking, chunk dispatch state, and per-recipient outcomes.

See [docs/database.md](file:///c:/Users/ptssh/Desktop/Email-delivery-system/docs/database.md) for full details.

---

## Local Installation & Docker Setup

### 1. Start Local Infrastructure (PostgreSQL, Redis, Mailpit)

```bash
docker compose up -d
```

Default ports exposed locally:
- **PostgreSQL:** `127.0.0.1:5440` (`COMPOSE_POSTGRES_DB`, `COMPOSE_POSTGRES_USER`, `COMPOSE_POSTGRES_PASSWORD`)
- **Redis:** `127.0.0.1:6390`
- **Mailpit SMTP:** `127.0.0.1:1025`
- **Mailpit Web UI:** `http://127.0.0.1:8025`

### 2. Install Dependencies & Configure Environment

```bash
npm install
cp .env.example .env
```

Update `.env` so `DATABASE_URL` matches your Docker Postgres credentials (default `COMPOSE_*` settings match `.env.example` automatically) and set a strong `INTERNAL_SERVICE_TOKEN` (minimum 16 characters).

### 3. Run Database Migrations

```bash
npm run migrate:status
npm run migrate
```

(Optional) Seed sample development templates for tenant `1`, organization `1`:

```bash
node scripts/seed-dev-templates.js
```

---

## Starting Each Runtime Role

Run each role in its own terminal (or together with PM2 via `pm2 start ecosystem.config.js`):

| Role | Command | Responsibility |
|---|---|---|
| `email-api` | `npm run start:api` | HTTP server on `:9120` handling `/health`, `/ready`, `/internal/emails`, `/internal/templates`, `/internal/bulk-jobs`, `/internal/dlq`, `/internal/outbox`, and `/internal/email-delivery/summary` |
| `email-outbox` | `npm run start:outbox` | Polls `email_outbox` (`PENDING`) and enqueues BullMQ jobs into Redis |
| `email-worker` | `npm run start:worker` | Consumes `email-critical`, `email-transactional`, and `email-bulk` queues, applies global SMTP rate limits, and sends mail via Nodemailer |
| `email-bulk-worker` | `npm run start:bulk-worker` | Dispatches queued bulk chunks (`email_bulk_chunks`) and processes batches through `emailAcceptance.service.js` |
| `email-reconciliation` | `npm run start:reconciliation` | Recovers crashed `PROCESSING` rows, requeues orphaned `QUEUED` backlog rows, and prunes expired `email_idempotency_keys` |

Verify health & readiness:

```bash
curl http://127.0.0.1:9120/health
curl http://127.0.0.1:9120/ready
```

---

## Key Environment Variables

See [.env.example](file:///c:/Users/ptssh/Desktop/Email-delivery-system/.env.example) for the complete annotated list. Essential variables:

- `PROCESS_ROLE` — One of `email-api`, `email-outbox`, `email-worker`, `email-bulk-worker`, `email-reconciliation`
- `DATABASE_URL` — PostgreSQL connection URI
- `REDIS_URL`, `REDIS_KEY_PREFIX` — Redis connection URI and BullMQ/rate-limit key namespace
- `INTERNAL_SERVICE_TOKEN` — Shared secret expected in `Authorization: Bearer <token>` from the BFF
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_REQUIRE_TLS`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM_EMAIL`, `SMTP_FROM_NAME` — Centralized SMTP server & sender identity
- `EMAIL_RAW_SEND_CALLERS` — Comma-separated caller IDs permitted to send `RAW` subject/body (`bff` by default)
- `EMAIL_TENANT_RATE_LIMIT_*` — Optional per-(tenant, org) HTTP API admission throttle
- `EMAIL_SMTP_RATE_LIMIT_*` — Global cross-worker Redis SMTP sending throttle
- `EMAIL_RETRY_*`, `EMAIL_DLQ_MAX_REDRIVES` — Retry attempts, backoff delays, jitter, and redrive cap

---

## API Endpoints & Example Requests

All `/internal/*` endpoints require:
- `Authorization: Bearer <INTERNAL_SERVICE_TOKEN>`
- `X-Tenant-Id: <positive integer>`
- `X-Organization-Id: <positive integer>`
- `Idempotency-Key: <string>` (required on `POST /internal/emails` and `POST /internal/templates/:id/test-send`)

### Send Email (`POST /internal/emails`)

```bash
curl -X POST http://127.0.0.1:9120/internal/emails \
  -H "Authorization: Bearer change-me-internal-service-token-min-16-chars" \
  -H "X-Tenant-Id: 1" \
  -H "X-Organization-Id: 1" \
  -H "Idempotency-Key: order-1001-receipt" \
  -H "Content-Type: application/json" \
  -d '{
    "recipients": [{ "type": "to", "email": "alice@example.com", "name": "Alice" }],
    "subject": "Order Confirmation #1001",
    "html": "<p>Thank you for your order!</p>",
    "text": "Thank you for your order!",
    "priority": "transactional"
  }'
```

Response (`202 Accepted`):

```json
{
  "success": true,
  "data": {
    "email_id": "1",
    "status": "QUEUED",
    "replayed": false
  }
}
```

Full API documentation is in [docs/api.md](file:///c:/Users/ptssh/Desktop/Email-delivery-system/docs/api.md).

---

## Reliability Lifecycle Concepts

- **Multi-Tenancy & Org Scoping:** Every DB row stores `tenant_id` and `organization_id` (`NOT NULL` on emails, outbox, attempts, transitions, DLQ, bulk jobs), and repositories filter by both IDs in SQL `WHERE` clauses. Cross-tenant/org lookups return `404` to avoid leaking existence.
- **Transactional Outbox:** Writing the email and its outbox row in the same DB transaction guarantees that either both exist or neither exists — eliminating "saved to DB, never pushed to Redis" bugs.
- **Idempotency:** Duplicate retries with the same `Idempotency-Key` and identical payload return the original email (`200` + `Idempotent-Replay: true`). Reusing a key with a different payload returns `409 IDEMPOTENCY_CONFLICT`.
- **Retries & DLQ:** Transient network or `4xx` SMTP errors schedule delayed retries (`30s -> 2m -> 10m -> 30m -> 2h` + jitter). Exhausted retries or permanent `5xx` errors transition the email to `FAILED_TERMINAL` and create an `OPEN` DLQ record.
- **Ambiguous Acceptance (`DELIVERY_UNKNOWN`):** SMTP `250 OK` means the relay accepted the message (`ACCEPTED`), not confirmed inbox delivery. If a connection drops mid-SMTP transfer or a worker crashes after setting `submission_started_at`, the message becomes `DELIVERY_UNKNOWN` and is never auto-resent.

---

## Testing & Linting

```bash
# Run unit tests (fast, zero external infrastructure required)
npm test

# Run integration tests (requires running PostgreSQL, Redis, Mailpit)
INTEGRATION_TESTS=1 npm run test:integration

# Run ESLint across the repository
npm run lint
```

---

## Known Limitations

- **No Confirmed Inbox Delivery / Bounce Tracking:** SMTP acceptance sets status to `ACCEPTED`; provider webhooks, bounce lists, and open/click tracking are intentionally omitted in this simplified portfolio build.
- **No Binary Attachments:** Email payloads support HTML, plain text, and template variables only (no external S3/document storage attachments).
- **Single Centralized SMTP Sender Identity:** All outgoing emails use `SMTP_FROM_EMAIL` / `SMTP_FROM_NAME` configured via server environment variables rather than per-tenant custom DKIM domains.
- **At-Least-Once Publishing vs. Exactly-Once Execution:** Outbox publishing is at-least-once and worker claims guard against duplicate execution in PostgreSQL, while SMTP handoff itself cannot guarantee network-level exactly-once delivery on mid-socket drops.

---

## Future Improvements

- Add OpenTelemetry tracing and Prometheus metrics endpoints (`/metrics`) across API and worker roles.
- Re-introduce optional bounce webhook ingestion if integrating a commercial relay such as SES or Postmark.
- Support Cursor-based pagination for very large email history tables.

---

## Study & Interview Guides

- [docs/LEARNING_ROADMAP.md](file:///c:/Users/ptssh/Desktop/Email-delivery-system/docs/LEARNING_ROADMAP.md) — Concept-by-concept study path mapped to real code
- [docs/CODE_WALKTHROUGH.md](file:///c:/Users/ptssh/Desktop/Email-delivery-system/docs/CODE_WALKTHROUGH.md) — End-to-end request & failure traces through every function
- [docs/INTERVIEW_GUIDE.md](file:///c:/Users/ptssh/Desktop/Email-delivery-system/docs/INTERVIEW_GUIDE.md) — 32 fresher backend interview questions & answers
- [docs/REFACTOR_REPORT.md](file:///c:/Users/ptssh/Desktop/Email-delivery-system/docs/REFACTOR_REPORT.md) — Full summary of simplifications & trade-offs
