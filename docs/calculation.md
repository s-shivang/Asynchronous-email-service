# Calculations: retry schedule, chunking, throughput, sizing

## 1. Retry schedule

Schedule table (ms): `[0, 30000, 120000, 600000, 1800000, 7200000]` for attempts 1–6, jitter `U(0, 15000)`.

| Attempt | Base delay | With jitter (max) | Cumulative worst case |
|---|---|---|---|
| 1 | 0 | 0 | 0 |
| 2 | 30 s | 45 s | 45 s |
| 3 | 2 min | 2 m 15 s | 3 m |
| 4 | 10 min | 10 m 15 s | 13 m 15 s |
| 5 | 30 min | 30 m 15 s | 43 m 30 s |
| 6 | 2 h | 2 h 15 s | 2 h 43 m 45 s |
| after 6 | — | — | `FAILED_TERMINAL` → DLQ |

Generic fallback beyond the table: `min(base × 2^(n−2), max) + U(0, jitter)` with `base = 30 s`, `max = 2 h`.

## 2. Bulk chunking

`chunks = ceil(unique_recipients / EMAIL_BULK_CHUNK_SIZE)`.

| Recipients | Chunk 250 | Chunk 500 |
|---|---|---|
| 1 000 | 4 | 2 |
| 10 000 | 40 | 20 |
| 50 000 (max) | 200 | 100 |

Job payload per chunk: `{ bulk_job_id, chunk_id, tenant_id, organization_id }` (≈ 100 bytes). Redis memory for a
50 000-recipient job ≈ 200 jobs × ~1 KB (BullMQ overhead) ≈ 200 KB. Recipient data stays in PostgreSQL.

## 3. Throughput

Per bulk worker process: `EMAIL_PROVIDER_RATE_LIMIT_MAX / EMAIL_PROVIDER_RATE_LIMIT_DURATION_MS` = 60 msg/s cap;
SMTP with a pooled Nodemailer transport (`pool: true, maxConnections: 5, maxMessages: 100`) realistically ≈ 10–25 msg/s
against Gmail/Hostinger-class relays. A 10 000-recipient campaign at 15 msg/s ≈ 11 min; at Gmail's 500/day workspace
limit it is not feasible at all — provider limits are surfaced on the provider config (`config.daily_limit`) and enforced
per tenant in Phase 13.

Critical queue: concurrency 5, no limiter; expected p95 enqueue→provider-accept < 3 s when idle.

## 4. Outbox publisher

Poll every 1 s, batch 100, `FOR UPDATE SKIP LOCKED` → ≤ 100 publishes/s per publisher process; two publishers can run
concurrently safely. Backlog after a 10-minute Redis outage at 20 msg/s ≈ 12 000 rows → drained in ~2 min.

## 5. Storage estimates

| Row | Approx size | 1 M messages |
|---|---|---|
| `email_messages` without rendered content | ~1.2 KB | 1.2 GB |
| `rendered_html` (typical 20–40 KB) | 30 KB | 30 GB ← reason for 90-day content retention |
| `email_recipients` (1.2 per message) | 0.4 KB | 0.5 GB |
| `email_delivery_attempts` (1.3 per message) | 0.5 KB | 0.65 GB |

## 6. Idempotency key retention

30 days × (sends/day) rows; at 50 k sends/day ≈ 1.5 M rows ≈ 300 MB — cleaned by the retention job.
