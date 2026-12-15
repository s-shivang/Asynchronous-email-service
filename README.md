# Asynchronous Email Service

Triostack Suite — tenant/organization-scoped email platform. PostgreSQL is the authoritative store (transactional
outbox); Redis/BullMQ execute delivery; providers are pluggable adapters (SMTP first). Browser traffic reaches it only
through the BFF with a private static token and trusted `X-Tenant-Id` / `X-Organization-Id` / optional `X-User-Id`
headers. See `docs/` for the full architecture and the phase reports.

**Current phase: 1 — runtime foundation.** No email is sent or queued yet.

## Quick start

```bash
docker compose up -d                       # PostgreSQL 5440, Redis 6390, Mailpit 1025/8025
npm install
cp .env.example .env                       # set INTERNAL_SERVICE_TOKEN + SECRET_ENCRYPTION_KEY
npm run migrate
npm start                                  # PROCESS_ROLE=email-api (default) on :9120
curl http://127.0.0.1:9120/health
curl http://127.0.0.1:9120/ready
```

Other roles: `PROCESS_ROLE=email-outbox npm start`, `PROCESS_ROLE=email-worker npm start` (or `pm2 start ecosystem.config.js`).

## Scripts

| Script | Purpose |
|---|---|
| `npm start` / `npm run dev` | run the role in `PROCESS_ROLE` (dev = `node --watch`) |
| `npm test` | unit tests (`node --test`, no infrastructure) |
| `npm run test:integration` | needs `INTEGRATION_TESTS=1` + Docker deps |
| `npm run lint` | ESLint |
| `npm run migrate` / `migrate:status` / `migrate:down` | SQL migrations in `src/db/migrations` |

## Docs

`docs/README.md` indexes: phase-0 audit, architecture/contracts, database plan, API map, BFF integration, integration
(callers, Notification Service), testing matrix, calculations, Docker, and `phase-1-foundation.md`.
