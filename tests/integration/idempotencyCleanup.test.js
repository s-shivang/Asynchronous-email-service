// Phase 13 hardening (review finding: "idempotency TTL never enforced/
// cleaned"): the periodic-cleanup half of the idempotency TTL fix, run from
// the email-reconciliation role. Exercises the real repository against
// Docker PostgreSQL. INTEGRATION_TESTS=1 DATABASE_URL=... REDIS_URL=... npm run test:integration
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createDatabase } = require("../../src/db");
const { createRepositories } = require("../../src/repositories");
const { createEmailAcceptanceService } = require("../../src/services/emailAcceptance.service");
const { createDeliveryAttemptService } = require("../../src/services/deliveryAttempt.service");
const { createReconciliationService } = require("../../src/services/reconciliation.service");
const { buildSendEmailSchema } = require("../../src/validators/emailRequest");
const { testEnvSource } = require("../support/env");

const enabled = process.env.INTEGRATION_TESTS === "1";
const skip = enabled ? false : "set INTEGRATION_TESTS=1 (and start docker compose) to run";

const sink = createMemorySink();
const logger = createLogger({ sink, level: "debug" });
const repositories = createRepositories();

let env;
let db;
let keySeq = 0;
const key = (label) => `itest-cleanup:${label}:${Date.now()}:${(keySeq += 1)}`;
const SCOPE = { tenantId: "910", organizationId: "911" };
const HASH = (label) => require("crypto").createHash("sha256").update(label).digest("hex");

test.before(async () => {
    if (!enabled) return;
    env = loadEnv({ source: testEnvSource({ DATABASE_URL: process.env.DATABASE_URL, REDIS_URL: process.env.REDIS_URL, EMAIL_IDEMPOTENCY_CLEANUP_BATCH_SIZE: "10" }), loadDotenv: false });
    db = createDatabase({ env, logger });
    await db.query("DELETE FROM email_idempotency_keys WHERE tenant_id = $1", [SCOPE.tenantId]);
});
test.after(async () => {
    if (!enabled) return;
    // This file's "historical" test creates a REAL email via the acceptance
    // service (PENDING email_outbox row included). Other integration files
    // that boot the real email-outbox/email-worker roles against this same
    // Postgres + Redis share this scope's leftover PENDING row otherwise --
    // publishing it as an actual BullMQ job that then pollutes later
    // "no jobs enqueued" assertions in other files. Clean up in FK-safe
    // order (children, then the idempotency reservation referencing
    // email_id, then the message itself).
    await db.query("DELETE FROM email_status_transitions WHERE tenant_id = $1", [SCOPE.tenantId]);
    await db.query("DELETE FROM email_outbox WHERE tenant_id = $1", [SCOPE.tenantId]);
    await db.query("DELETE FROM email_recipients WHERE tenant_id = $1", [SCOPE.tenantId]);
    await db.query("DELETE FROM email_idempotency_keys WHERE tenant_id = $1", [SCOPE.tenantId]);
    await db.query("DELETE FROM email_messages WHERE tenant_id = $1", [SCOPE.tenantId]);
    await db.close();
});

const insertRow = ({ idempotencyKey, expiresAt, emailId = null }) =>
    db.query(
        `INSERT INTO email_idempotency_keys (tenant_id, organization_id, idempotency_key, operation, request_hash, expires_at, email_id)
         VALUES ($1, $2, $3, 'send', $4, $5, $6)`,
        [SCOPE.tenantId, SCOPE.organizationId, idempotencyKey, HASH(idempotencyKey), expiresAt, emailId]
    );

test("cleanup removes expired reservations and leaves non-expired / no-TTL ones alone", { skip }, async () => {
    const reconciliation = createReconciliationService({ env, logger, db, repositories, deliveryAttemptService: createDeliveryAttemptService({ env, logger, db }) });

    const expiredKey = key("expired");
    const freshKey = key("fresh");
    const noTtlKey = key("no-ttl");
    await insertRow({ idempotencyKey: expiredKey, expiresAt: new Date(Date.now() - 3600000) });
    await insertRow({ idempotencyKey: freshKey, expiresAt: new Date(Date.now() + 3600000) });
    await insertRow({ idempotencyKey: noTtlKey, expiresAt: null });

    const result = await reconciliation.cleanupIdempotency();
    assert.ok(result.totalDeleted >= 1);

    const rows = (await db.query("SELECT idempotency_key FROM email_idempotency_keys WHERE tenant_id = $1", [SCOPE.tenantId])).rows.map((r) => r.idempotency_key);
    assert.ok(!rows.includes(expiredKey), "expired reservation must be removed");
    assert.ok(rows.includes(freshKey), "non-expired reservation must survive cleanup");
    assert.ok(rows.includes(noTtlKey), "a reservation with no TTL (expires_at NULL) must never be cleaned up");
});

test("cleanup batches: more expired rows than one batch -> a single cleanupIdempotency() call still removes all of them", { skip }, async () => {
    const reconciliation = createReconciliationService({ env, logger, db, repositories, deliveryAttemptService: createDeliveryAttemptService({ env, logger, db }) });

    const keys = Array.from({ length: 25 }, (_, i) => key(`batch-${i}`));
    for (const k of keys) await insertRow({ idempotencyKey: k, expiresAt: new Date(Date.now() - 1000) });

    // EMAIL_IDEMPOTENCY_CLEANUP_BATCH_SIZE is 10 (test env override above),
    // so removing 25 rows requires 3 bounded DELETE statements, never one
    // unbounded DELETE against the whole expired set.
    const result = await reconciliation.cleanupIdempotency();
    assert.ok(result.batches >= 3, `expected at least 3 batches for 25 rows at batch size 10, got ${result.batches}`);

    const remaining = await db.query("SELECT count(*)::int AS n FROM email_idempotency_keys WHERE idempotency_key = ANY($1)", [keys]);
    assert.equal(remaining.rows[0].n, 0);
});

test("cleanup NEVER deletes email_messages -- only the idempotency reservation itself", { skip }, async () => {
    const acceptance = createEmailAcceptanceService({ env, logger, db, repositories });
    const reconciliation = createReconciliationService({ env, logger, db, repositories, deliveryAttemptService: createDeliveryAttemptService({ env, logger, db }) });

    const k = key("historical");
    const body = buildSendEmailSchema(env).parse({
        event_code: "payment.received",
        recipients: [{ type: "to", email: "customer@example.com" }],
        subject: "Hello",
        html: "<p>hi</p>",
        priority: "transactional",
    });
    const scope = { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, userId: null, softwareId: null, actorType: "SERVICE", authType: null, caller: "bff", idempotencyKey: k, requestId: "cleanup-hist" };
    const outcome = await acceptance.accept({ scope, body, requestId: "cleanup-hist" });
    assert.equal(outcome.replayed, false);
    const emailId = outcome.emailId;

    await db.query("UPDATE email_idempotency_keys SET expires_at = now() - interval '1 hour' WHERE idempotency_key = $1", [k]);

    const result = await reconciliation.cleanupIdempotency();
    assert.ok(result.totalDeleted >= 1);

    assert.equal((await db.query("SELECT count(*)::int AS n FROM email_idempotency_keys WHERE idempotency_key = $1", [k])).rows[0].n, 0);
    // The historical email row is untouched -- ON DELETE RESTRICT makes it
    // structurally impossible for the reservation delete to have cascaded.
    const message = (await db.query("SELECT id, status FROM email_messages WHERE id = $1", [emailId])).rows[0];
    assert.ok(message, "email_messages row must still exist after idempotency cleanup");
    assert.equal(message.id, emailId);
});
