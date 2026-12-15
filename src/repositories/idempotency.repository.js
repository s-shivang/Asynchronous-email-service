// email_idempotency_keys. Expiry-aware reservation (Phase 13 hardening,
// review finding: "idempotency TTL never enforced/cleaned"). A plain
// `INSERT ... ON CONFLICT DO NOTHING` can only answer "does a row for this
// key already exist" -- it has no notion of "but that row expired", so the
// previous implementation replayed (or 409'd) against an expired
// reservation forever and the idempotency_key namespace only ever grew.
//
// The service-level flow this repository supports, inside one DB transaction:
//
//   insertIfAbsent (INSERT ... ON CONFLICT DO NOTHING) -- the fast path for
//   a key that has genuinely never been seen before: Postgres's own unique
//   index arbitrates concurrent first-time inserts, exactly as the original
//   implementation relied on.
//     got a row     -> done, this IS the (fresh) reservation
//     no row (conflict) -> a row for this key already exists (fresh or
//       expired) -- fall through to:
//
//   findForUpdateInScope -- SELECT ... FOR UPDATE, locking that row for the
//   rest of the transaction so a second concurrent request for the SAME key
//   serializes on it rather than racing.
//     expires_at <= now()  -> deleteByIdInScope() the expired reservation,
//                             then insertIfAbsent() again -- safe from a
//                             concurrent unique-violation because this
//                             transaction still holds the row lock (via the
//                             delete) until it commits, so no other
//                             transaction can insert for this key in
//                             between. The FK from email_id to
//                             email_messages is ON DELETE RESTRICT
//                             specifically so this can never cascade into
//                             deleting message history -- only the
//                             reservation row itself is removed.
//     otherwise            -> caller compares request_hash: same -> replay,
//                             different -> 409 IDEMPOTENCY_CONFLICT.
//
// Why NOT "SELECT ... FOR UPDATE first, then INSERT if absent": Postgres
// cannot lock a row that doesn't exist yet, so two transactions racing on a
// brand-new key would both see "no row" and both attempt to INSERT,
// producing a real unique-constraint violation instead of a clean
// replay/conflict decision (verified against a real concurrent-request
// regression during development). Trying the INSERT first restores exactly
// the original implementation's concurrency guarantee for new keys, while
// FOR UPDATE is what makes "two requests racing right after an EXISTING
// key's expiry" resolve to exactly one new reservation: the loser blocks on
// the locked row until the winner commits its delete+insert, then re-reads
// and observes the FRESH (non-expired) row -- taking the "not expired"
// branch instead of racing its own delete/insert against the winner's.
const COLUMNS = `id, tenant_id, organization_id, idempotency_key, operation, request_hash, email_id, response_snapshot, created_at, expires_at`;

/**
 * @returns {Promise<object|null>} the new row, or null if a row for this key already exists
 */
// Phase 15 (platform/system email): a PLATFORM reservation has tenant_id =
// organization_id = NULL. Plain SQL uniqueness/equality never treats NULL
// as equal to NULL, so this table's uniqueness is enforced by an
// EXPRESSION index over COALESCE(tenant_id, 0)/COALESCE(organization_id, 0)
// (migration 012, replacing migration 002's plain multi-column UNIQUE
// constraint -- same established pattern as email_templates'
// uq_email_templates_scope_code) rather than a raw column-list constraint,
// and ON CONFLICT below targets that exact expression so two concurrent
// identical platform requests still collide correctly. Every read/update
// predicate uses IS NOT DISTINCT FROM instead of `=` for the same reason.
const insertIfAbsent = async (db, { tenantId, organizationId, idempotencyKey, operation, requestHash, expiresAt }) => {
    const result = await db.query(
        `INSERT INTO email_idempotency_keys (tenant_id, organization_id, idempotency_key, operation, request_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (COALESCE(tenant_id, 0), COALESCE(organization_id, 0), idempotency_key) DO NOTHING
         RETURNING ${COLUMNS}`,
        [tenantId, organizationId, idempotencyKey, operation, requestHash, expiresAt || null]
    );
    return result.rows[0] || null;
};

// Phase 15 hardening (review item 3, query-plan verification): this lookup
// has no `id =` predicate to fall back on, so it genuinely NEEDS index
// support -- and `tenant_id IS NOT DISTINCT FROM $1` does NOT match
// migration 012's COALESCE(tenant_id, 0) expression index (proven with
// EXPLAIN ANALYZE against a 100k-row synthetic table: it silently degraded
// to a full sequential scan). Written in the exact COALESCE shape the index
// was built on -- confirmed back to an Index Scan on
// uq_email_idempotency_keys_scope at the same data volume.
const findForUpdateInScope = async (db, { tenantId, organizationId, idempotencyKey }) => {
    const result = await db.query(
        `SELECT ${COLUMNS} FROM email_idempotency_keys
         WHERE COALESCE(tenant_id, 0) = COALESCE($1::bigint, 0) AND COALESCE(organization_id, 0) = COALESCE($2::bigint, 0) AND idempotency_key = $3
         FOR UPDATE`,
        [tenantId, organizationId, idempotencyKey]
    );
    return result.rows[0] || null;
};

const deleteByIdInScope = async (db, { id, tenantId, organizationId }) => {
    await db.query(`DELETE FROM email_idempotency_keys WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3`, [id, tenantId, organizationId]);
};

const attachEmail = async (db, { id, tenantId, organizationId, emailId, responseSnapshot }) => {
    const result = await db.query(
        `UPDATE email_idempotency_keys SET email_id = $4, response_snapshot = $5::jsonb
         WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, emailId, JSON.stringify(responseSnapshot || {})]
    );
    return result.rows[0] || null;
};

/**
 * Bounded batch delete of expired reservations (Phase 13: periodic cleanup,
 * run from the email-reconciliation role). Deletes at most `limit` rows in
 * ONE statement -- callers repeat this until a call reports fewer than
 * `limit` deleted, so a backlog of millions of expired rows is never
 * targeted by a single giant DELETE (spec: "Do not issue one giant delete
 * against millions of rows"). ON DELETE RESTRICT on email_id guarantees
 * this can never delete an email_messages row as a side effect -- only the
 * idempotency reservation itself.
 * @returns {Promise<number>} rows deleted by this call (< limit means caught up)
 */
const deleteExpiredBatch = async (db, { limit }) => {
    const result = await db.query(
        `DELETE FROM email_idempotency_keys
         WHERE id IN (
             SELECT id FROM email_idempotency_keys
             WHERE expires_at IS NOT NULL AND expires_at < now()
             ORDER BY expires_at
             LIMIT $1
         )`,
        [limit]
    );
    return result.rowCount;
};

module.exports = { insertIfAbsent, findForUpdateInScope, deleteByIdInScope, attachEmail, deleteExpiredBatch };
