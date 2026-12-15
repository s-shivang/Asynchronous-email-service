# Docker for dependencies (local development & integration tests)

The service itself runs natively (Node + PM2, matching every Triostack deployment). Docker provides only the
dependencies. Docker 29.5 / Compose v5.1 are installed on this machine.

`docker-compose.yml` (created in Phase 1):

| Service | Image | Host port | Purpose |
|---|---|---|---|
| `postgres` | `postgres:16-alpine` | `5440` → 5432 | database `triostack_email`, user/password `triostack` / `triostack` |
| `redis` | `redis:7-alpine` | `6390` → 6379 | BullMQ, `--appendonly yes` |
| `mailpit` | `axllent/mailpit` | `1025` SMTP, `8025` web UI | SMTP sink for local sends and integration tests (no real mail leaves the machine) |

Non-default host ports avoid clashing with any locally installed Postgres/Redis.

```bash
cd Desktop/service/asynchronous-email-service
docker compose up -d
docker compose ps
npm run migrate
npm run dev                 # PROCESS_ROLE=all
# integration tests
npm run test:integration
# stop
docker compose down         # add -v to wipe data
```

Optional `Dockerfile` + `docker-compose.full.yml` will run the three roles as containers for demo purposes only; PM2
(`ecosystem.config.js`) remains the deployment path.
