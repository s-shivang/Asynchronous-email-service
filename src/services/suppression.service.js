// Suppression CRUD + the create-if-not-already-active operation both the
// webhook processor and manual admin action share (spec §12: duplicate
// events must never duplicate a suppression). Uses the SAME email
// normalization as message acceptance (utils/emailAddress.js) -- never a
// second, inconsistent normalizer (spec §18).
const crypto = require("crypto");
const { AppError } = require("../errors/AppError");
const { parseEmailAddress } = require("../utils/emailAddress");
const { createRepositories } = require("../repositories");

const present = (row) => ({
    id: row.id,
    tenant_id: row.tenant_id,
    organization_id: row.organization_id,
    normalized_email: row.normalized_email,
    reason: row.reason,
    source: row.source,
    note: row.note,
    active: row.active,
    email_id: row.email_id,
    recipient_id: row.recipient_id,
    webhook_event_id: row.webhook_event_id,
    provider_config_id: row.provider_config_id,
    expires_at: row.expires_at,
    created_by_user_id: row.created_by_user_id,
    actor_type: row.actor_type,
    released_at: row.released_at,
    released_by_user_id: row.released_by_user_id,
    release_reason: row.release_reason,
    created_at: row.created_at,
    updated_at: row.updated_at,
});

const UNIQUE_VIOLATION = "23505";

/**
 * @param {{ env: { EMAIL_ADMIN_LIST_DEFAULT_LIMIT: number, EMAIL_ADMIN_LIST_MAX_LIMIT: number }, logger: object, db: object, repositories?: object }} deps
 */
const createSuppressionService = ({ env, logger, db, repositories = createRepositories() }) => {
    const defaultLimit = env.EMAIL_ADMIN_LIST_DEFAULT_LIMIT;
    const maxLimit = env.EMAIL_ADMIN_LIST_MAX_LIMIT;
    /**
     * Idempotent create: if an active suppression already exists for this
     * address, that existing row is returned unchanged (spec §12 -- a
     * duplicate hard-bounce/complaint webhook, or an admin re-suppressing an
     * already-suppressed address, must never create a second active row or
     * error). Relies on the partial unique index
     * (tenant_id, organization_id, normalized_email) WHERE active as the
     * actual concurrency guarantee -- catching the unique-violation here is
     * the safety net for the race, not the primary mechanism.
     */
    const suppressIfNotActive = async (client, { tenantId, organizationId, email, reason, source, note, emailId, recipientId, webhookEventId, providerConfigId, createdByUserId, actorType }) => {
        const parsed = parseEmailAddress(email);
        if (!parsed.ok) throw AppError.validation(`Invalid email address: ${parsed.reason}`, [{ path: "email", message: parsed.reason }]);
        const normalizedEmail = parsed.normalized;

        const existing = await repositories.suppressions.isActiveInScope(client, { tenantId, organizationId, normalizedEmail });
        if (existing) return { row: existing, created: false };

        const emailHash = crypto.createHash("sha256").update(normalizedEmail, "utf8").digest("hex");
        try {
            const row = await repositories.suppressions.insertActive(client, {
                tenantId,
                organizationId,
                normalizedEmail,
                emailHash,
                reason,
                source,
                note,
                emailId,
                recipientId,
                webhookEventId,
                providerConfigId,
                createdByUserId,
                actorType,
            });
            logger.info("suppression.created", { suppressionId: row.id, tenantId, organizationId, reason, source });
            return { row, created: true };
        } catch (error) {
            if (error.code === UNIQUE_VIOLATION) {
                // Lost a race to a concurrent insert -- the other one won, fetch and return it (spec §55/§66).
                const nowActive = await repositories.suppressions.isActiveInScope(client, { tenantId, organizationId, normalizedEmail });
                if (nowActive) return { row: nowActive, created: false };
            }
            throw error;
        }
    };

    const createManual = async ({ scope, body }) => {
        const outcome = await db.withTransaction((client) =>
            suppressIfNotActive(client, {
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                email: body.email,
                reason: "MANUAL",
                source: "manual",
                note: body.note ?? body.reason_note ?? null,
                createdByUserId: scope.userId,
                actorType: scope.actorType,
            })
        );
        return present(outcome.row);
    };

    const getById = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.suppressions.findByIdInScope(db, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Suppression not found");
        return present(row);
    };

    const list = async ({ tenantId, organizationId, filters, page = 1, limit = defaultLimit }) => {
        const boundedLimit = Math.min(Math.max(1, limit), maxLimit);
        const boundedPage = Math.max(1, page);
        const offset = (boundedPage - 1) * boundedLimit;
        const [items, total] = await Promise.all([
            repositories.suppressions.listInScope(db, { tenantId, organizationId, filters, limit: boundedLimit, offset }),
            repositories.suppressions.countInScope(db, { tenantId, organizationId, filters }),
        ]);
        return { items: items.map(present), pagination: { page: boundedPage, limit: boundedLimit, total, total_pages: Math.max(1, Math.ceil(total / boundedLimit)) } };
    };

    /** Release (spec §38): NOT delete. A future re-suppression is a brand-new row (spec §39). */
    const release = async ({ id, scope, body }) => {
        const row = await repositories.suppressions.releaseInScope(db, { id, tenantId: scope.tenantId, organizationId: scope.organizationId, releasedByUserId: scope.userId, releaseReason: body?.release_reason ?? null });
        if (!row) throw AppError.notFound("Active suppression not found");
        logger.info("suppression.released", { suppressionId: id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        return present(row);
    };

    /** Used by emailAcceptance.service.js (spec §19-21) -- returns normalized-email -> suppression row for whichever of the given addresses are currently suppressed. */
    const findActiveForRecipients = async ({ tenantId, organizationId, normalizedEmails }) => {
        const rows = await repositories.suppressions.listActiveForEmailsInScope(db, { tenantId, organizationId, normalizedEmails });
        return new Map(rows.map((r) => [r.normalized_email, r]));
    };

    /**
     * Phase 13 hardening: the ONE shared suppression-check primitive every
     * acceptance path must call -- extracted after a review found
     * templateTestSend.service.js reimplementing the send pipeline WITHOUT
     * this check at all (TEST-classified sends could reach a suppressed,
     * previously hard-bounced/complained recipient, directly contradicting
     * the Phase 10 spec's "TEST-classified sends do not bypass suppression").
     * Never duplicate this logic in a third place -- every new acceptance
     * path (send, test-send, and any future one) must call this instead.
     *
     * Mutates each recipient object in place with `.suppressed`/
     * `.suppressionReason` (matching the shape `recipient.repository.js#insertMany`
     * already expects) and throws `AppError.suppressed()` when EVERY recipient
     * is suppressed (spec §20: never partially queue a message with zero
     * deliverable recipients, including the single-recipient case).
     *
     * @param {{ tenantId: string, organizationId: string, recipients: Array<{ normalized: string, suppressed?: boolean, suppressionReason?: string }> }} input
     * @returns {Promise<{ suppressedCount: number }>}
     */
    const applySuppressionCheck = async ({ tenantId, organizationId, recipients }) => {
        const activeSuppressions = await findActiveForRecipients({ tenantId, organizationId, normalizedEmails: recipients.map((r) => r.normalized) });
        for (const recipient of recipients) {
            const suppression = activeSuppressions.get(recipient.normalized);
            if (suppression) {
                recipient.suppressed = true;
                recipient.suppressionReason = suppression.reason;
            }
        }
        const suppressedCount = recipients.filter((r) => r.suppressed).length;
        if (suppressedCount === recipients.length) {
            throw AppError.suppressed(
                recipients.length === 1 ? "Recipient is suppressed and cannot be sent to" : "All recipients are suppressed and cannot be sent to",
                recipients.filter((r) => r.suppressed).map((r) => ({ path: "recipients", message: `${r.normalized} is suppressed (${r.suppressionReason})` }))
            );
        }
        if (suppressedCount > 0) {
            logger.info("suppression.recipients_blocked", { tenantId, organizationId, suppressedCount, totalRecipients: recipients.length });
        }
        return { suppressedCount };
    };

    return { suppressIfNotActive, createManual, getById, list, release, findActiveForRecipients, applySuppressionCheck, present };
};

module.exports = { createSuppressionService };
