// email_suppressions access. Every statement filters by tenant_id +
// organization_id (never a bare email lookup across tenants, spec §17) --
// including the one read the send-acceptance path uses on every single
// TEMPLATE/RAW send (isActiveInScope), which must stay index-backed and fast.

const COLUMNS = `
    id, tenant_id, organization_id, normalized_email, email_hash, reason, source, note, active,
    email_id, recipient_id, webhook_event_id, provider_config_id, expires_at,
    created_by_user_id, actor_type, released_at, released_by_user_id, release_reason,
    created_at, updated_at`;

/**
 * Insert a new ACTIVE suppression. Guarded by the partial unique index
 * `uq_email_suppressions_scope_email_active` -- inserting while one is
 * already active for the same (tenant, org, normalized_email) raises a
 * unique-violation, which callers (suppression.service.js,
 * webhookProcessor.service.js) catch and treat as "already suppressed,
 * nothing to do" (spec §12: duplicate events must never duplicate a
 * suppression).
 */
const insertActive = async (db, row) => {
    const result = await db.query(
        `INSERT INTO email_suppressions (
            tenant_id, organization_id, normalized_email, email_hash, reason, source, note,
            email_id, recipient_id, webhook_event_id, provider_config_id, expires_at,
            created_by_user_id, actor_type
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        RETURNING ${COLUMNS}`,
        [
            row.tenantId,
            row.organizationId,
            row.normalizedEmail,
            row.emailHash,
            row.reason,
            row.source,
            row.note ?? null,
            row.emailId ?? null,
            row.recipientId ?? null,
            row.webhookEventId ?? null,
            row.providerConfigId ?? null,
            row.expiresAt ?? null,
            row.createdByUserId ?? null,
            row.actorType,
        ]
    );
    return result.rows[0];
};

// Phase 13 fix: both queries below now also check `expires_at` -- previously
// only `active` was checked, so the (unused-until-now, but real and
// documented) expiry column had no actual effect. Nothing currently SETS
// expires_at (manual/hard-bounce/complaint suppression all leave it NULL),
// so this is a no-op for every existing row and does not change today's
// behavior -- it only makes the column's documented semantics actually true
// once something eventually does set it, rather than leaving a schema field
// that silently does nothing.
const NOT_EXPIRED = "(expires_at IS NULL OR expires_at > now())";

/** The hot path: is this address currently suppressed for this tenant/org? Index-backed by the same partial unique index that enforces "at most one active row". */
const isActiveInScope = async (db, { tenantId, organizationId, normalizedEmail }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_suppressions WHERE tenant_id = $1 AND organization_id = $2 AND normalized_email = $3 AND active AND ${NOT_EXPIRED} LIMIT 1`, [tenantId, organizationId, normalizedEmail]);
    return result.rows[0] || null;
};

/** Batch form of isActiveInScope for a multi-recipient send (spec §21) -- one query instead of N. */
const listActiveForEmailsInScope = async (db, { tenantId, organizationId, normalizedEmails }) => {
    if (!normalizedEmails.length) return [];
    const result = await db.query(`SELECT ${COLUMNS} FROM email_suppressions WHERE tenant_id = $1 AND organization_id = $2 AND normalized_email = ANY($3::text[]) AND active AND ${NOT_EXPIRED}`, [tenantId, organizationId, normalizedEmails]);
    return result.rows;
};

const findByIdInScope = async (db, { id, tenantId, organizationId }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_suppressions WHERE id = $1 AND tenant_id = $2 AND organization_id = $3`, [id, tenantId, organizationId]);
    return result.rows[0] || null;
};

const buildListWhere = ({ tenantId, organizationId, filters = {} }) => {
    const clauses = ["tenant_id = $1", "organization_id = $2"];
    const params = [tenantId, organizationId];
    const push = (clause, value) => {
        params.push(value);
        clauses.push(clause.replace("$$", `$${params.length}`));
    };
    if (filters.reason) push("reason = $$", filters.reason);
    if (filters.source) push("source = $$", filters.source);
    if (filters.active !== undefined) push("active = $$", filters.active);
    if (filters.search) {
        params.push(`%${filters.search}%`);
        clauses.push(`normalized_email ILIKE $${params.length}`);
    }
    if (filters.createdFrom) push("created_at >= $$", filters.createdFrom);
    if (filters.createdTo) push("created_at <= $$", filters.createdTo);
    return { where: clauses.join(" AND "), params };
};

const listInScope = async (db, { tenantId, organizationId, filters, limit, offset }) => {
    const { where, params } = buildListWhere({ tenantId, organizationId, filters });
    const result = await db.query(`SELECT ${COLUMNS} FROM email_suppressions WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
    return result.rows;
};

const countInScope = async (db, { tenantId, organizationId, filters }) => {
    const { where, params } = buildListWhere({ tenantId, organizationId, filters });
    const result = await db.query(`SELECT count(*)::int AS n FROM email_suppressions WHERE ${where}`, params);
    return result.rows[0].n;
};

/** Release (spec §38): NOT a delete -- records released_at/by/reason and clears `active` so a new suppression can be created later (spec §39). */
const releaseInScope = async (db, { id, tenantId, organizationId, releasedByUserId, releaseReason }) => {
    const result = await db.query(
        `UPDATE email_suppressions
         SET active = false, released_at = now(), released_by_user_id = $4, release_reason = $5
         WHERE id = $1 AND tenant_id = $2 AND organization_id = $3 AND active
         RETURNING ${COLUMNS}`,
        [id, tenantId, organizationId, releasedByUserId ?? null, releaseReason ?? null]
    );
    return result.rows[0] || null;
};

module.exports = { insertActive, isActiveInScope, listActiveForEmailsInScope, findByIdInScope, listInScope, countInScope, releaseInScope };
