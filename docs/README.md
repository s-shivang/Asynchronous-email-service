# Asynchronous Email Service — Documentation

| Doc | Content |
|---|---|
| [phase-0-audit.md](phase-0-audit.md) | Repository audit (A–R), risks, phase plan |
| [architecture.md](architecture.md) | Frozen contracts: headers, envelope, error/status taxonomy, env, Redis namespace, idempotency, retry, rollback |
| [database.md](database.md) | Tables, columns, indexes, migrations per phase |
| [api.md](api.md) | Service, BFF and frontend route map with permissions |
| [bff-integration-report.md](bff-integration-report.md) | BFF proxy family, header injection, error normalization |
| [integration.md](integration.md) | Caller identities, Notification Service contract, legacy caller migration, permissions/navigation data |
| [testing.md](testing.md) | Acceptance matrix → tests → phases |
| [calculation.md](calculation.md) | Retry, chunking, throughput and storage math |
| [docker.md](docker.md) | Local dependencies via Docker Compose |
| [phase-1-foundation.md](phase-1-foundation.md) | Phase 1 report: runtime foundation, roles, env, migrations, health/ready, tests, shutdown |
| [phase-2-persistence-send-api.md](phase-2-persistence-send-api.md) | Phase 2 report: core schema, durable POST/GET/cancel, idempotency, transaction boundary, publisher contract |
| [phase-3-queue-reliability.md](phase-3-queue-reliability.md) | Phase 3 report: outbox publisher, BullMQ job ids, worker state guards, retry classifier/schedule, DLQ, Redis outage/recovery, Phase 4 provider boundary |
| [phase-4-smtp-provider.md](phase-4-smtp-provider.md) | Phase 4 report: provider registry, SMTP adapter, credential encryption, provider/sender CRUD and selection, SMTP outcome mapping, reconciliation, Phase 3 backlog recovery, Phase 5 handoff |
| [phase-6-delivery-admin.md](phase-6-delivery-admin.md) | Phase 6 report: message list/detail, attempt/transition history, DLQ list/detail, transactional redrive, DLQ lifecycle, BFF mappings, Phase 7 handoff |
| [phase-7-template-backend.md](phase-7-template-backend.md) | Phase 7 report: template/version model, immutability, designer JSON schema, variable schema, restricted renderer, layouts, resolution hierarchy, exact-version freezing, preview/publish/rollback/test-send, BFF mappings, Phase 8 handoff |

Phase reports are appended as `phase-N-report.md`.
