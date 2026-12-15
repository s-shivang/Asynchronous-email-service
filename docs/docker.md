# Docker Compose Local Infrastructure

Local development and integration tests run dependencies in Docker while the Node.js processes (`email-api`, `email-outbox`, `email-worker`, `email-bulk-worker`, `email-reconciliation`) run natively on your host via `npm` or `pm2`.

## Services (`docker-compose.yml`)

| Service | Container | Image | Host Port(s) | Purpose |
|---|---|---|---|---|
| PostgreSQL | `aes-postgres` | `postgres:16-alpine` | `5440 -> 5432` | Authoritative relational database |
| Redis | `aes-redis` | `redis:7-alpine` | `6390 -> 6379` | BullMQ queues and Redis rate-limit token buckets |
| Mailpit | `aes-mailpit` | `axllent/mailpit:latest` | `1025` (SMTP), `8025` (Web UI & API) | Local fake SMTP server & inbox inspector |

## Quick Commands

```bash
# Start all 3 dependencies
docker compose up -d

# Check container health
docker compose ps

# Stop containers (preserves volumes)
docker compose down

# Stop containers AND delete volumes (fresh database reset)
docker compose down -v
```

## Customizing Ports & Credentials

`docker-compose.yml` reads `COMPOSE_*` variables from `.env` automatically:

```env
COMPOSE_POSTGRES_DB=emaildb
COMPOSE_POSTGRES_USER=postgres
COMPOSE_POSTGRES_PASSWORD=bhavya
COMPOSE_POSTGRES_PORT=5440
COMPOSE_REDIS_PORT=6390
COMPOSE_MAILPIT_SMTP_PORT=1025
COMPOSE_MAILPIT_UI_PORT=8025
```

Ensure `DATABASE_URL` and `REDIS_URL` in `.env` match those credentials and ports.

## Inspecting Sent Emails in Mailpit

Open [http://127.0.0.1:8025](http://127.0.0.1:8025) in your browser to inspect every email delivered by `email-worker`, including headers (`From`, `To`, `Reply-To`), HTML body, and plain text body.
