// Shared expiry-aware idempotency reservation (Phase 13 hardening, review
// finding: "idempotency TTL never enforced/cleaned"). Used identically by
// emailAcceptance.service.js and templateTestSend.service.js -- never
// reimplemented inline a second time, same discipline as
// suppression.service.js's applySuppressionCheck.
//
// Call inside an open DB transaction (client), after any pre-reservation
// validation (template lock, suppression) has already passed.
const { AppError } = require("../errors/AppError");

// Practically this loop runs once (fresh key) or twice (expired key: one
// failed insert, one delete+insert) -- the cap only guards against a
// theoretical repeated race, never a normal call path.
const RESERVE_MAX_ATTEMPTS = 3;

/**
 * @returns {Promise<{ replay: false, row: object } | { replay: true, message: object }>}
 */
const reserveIdempotencyKey = async (client, { repositories, scope, operation, requestHash, expiresAt }) => {
    const attemptInsert = () =>
        repositories.idempotency.insertIfAbsent(client, {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            idempotencyKey: scope.idempotencyKey,
            operation,
            requestHash,
            expiresAt,
        });

    for (let attempt = 0; attempt < RESERVE_MAX_ATTEMPTS; attempt += 1) {
        // Fast path: a key that has genuinely never been seen before is
        // arbitrated by Postgres's own unique index, exactly like the
        // original ON CONFLICT DO NOTHING implementation -- no row exists
        // for SELECT ... FOR UPDATE to lock, so trying the INSERT first is
        // what keeps two brand-new concurrent requests from both observing
        // "no row" and both attempting to insert.
        const inserted = await attemptInsert();
        if (inserted) return { replay: false, row: inserted };

        // A row for this key already exists (fresh or expired). Lock it for
        // the rest of this transaction so a concurrent request for the SAME
        // key serializes on it rather than racing.
        const existing = await repositories.idempotency.findForUpdateInScope(client, {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            idempotencyKey: scope.idempotencyKey,
        });
        if (!existing) continue; // raced with a concurrent delete that has since committed -- retry the insert

        if (existing.expires_at && existing.expires_at <= new Date()) {
            // Expired: delete the stale reservation and reserve fresh. The
            // old email itself (if any) remains historical -- only the
            // reservation row is deleted (ON DELETE RESTRICT on email_id
            // makes this structurally impossible to cascade into
            // email_messages). Safe from a concurrent unique-violation
            // because this transaction still holds the row lock (via the
            // delete) until it commits -- no other transaction can insert
            // for this key in between.
            await repositories.idempotency.deleteByIdInScope(client, { id: existing.id, tenantId: scope.tenantId, organizationId: scope.organizationId });
            const insertedAfterExpiry = await attemptInsert();
            if (insertedAfterExpiry) return { replay: false, row: insertedAfterExpiry };
            continue; // should not happen given the lock above; retry rather than crash
        }

        if (existing.request_hash !== requestHash || existing.operation !== operation) {
            throw AppError.idempotencyConflict();
        }
        if (!existing.email_id) {
            // Held under FOR UPDATE, so this is not a concurrent-writer race
            // -- it means attach never ran for this reservation.
            throw AppError.conflict("Idempotency-Key reservation is in progress; retry the request");
        }
        const message = await repositories.emails.findByIdInScope(client, {
            id: existing.email_id,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
        });
        if (!message) throw AppError.conflict("Idempotent record is no longer available");
        return { replay: true, message };
    }
    throw AppError.conflict("Idempotency-Key reservation is in progress; retry the request");
};

module.exports = { reserveIdempotencyKey };
