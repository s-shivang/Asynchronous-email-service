// Asynchronous delivery-feedback state machine (spec §25-28). Pure logic,
// no I/O -- webhookProcessor.service.js applies whatever this module decides
// inside its own transaction, using repository methods guarded on the exact
// predicate this module already checked (never trusting the decision alone
// without a DB-level guard too -- see recipient.repository.js).
//
// DEFERRED is deliberately NOT a email_recipients.status value (that enum is
// frozen: PENDING|ACCEPTED|DELIVERED|BOUNCED|COMPLAINED|FAILED|SUPPRESSED|
// CANCELLED|UNKNOWN, migration 002). A "deferred" webhook event means "the
// provider is still trying" -- an attempt-in-progress signal, not a
// recipient outcome, so it is recorded in email_webhook_events for audit
// but never mutates email_recipients.status. Only DELIVERED/BOUNCED/
// COMPLAINED are ever written to a recipient's status by this module.
const RECIPIENT_TARGET_STATUS = Object.freeze({ DELIVERED: "DELIVERED", BOUNCED: "BOUNCED", COMPLAINED: "COMPLAINED" });

/** Which email_recipients timestamp column records when a given status was last (re)applied. */
const TIMESTAMP_FIELD_BY_STATUS = Object.freeze({ DELIVERED: "delivered_at", BOUNCED: "bounced_at", COMPLAINED: "complained_at" });

/**
 * Decide whether a normalized webhook event should mutate a recipient's
 * status, and to what.
 *
 * Rules, in order:
 *   1. DEFERRED/UNKNOWN never mutate recipient status (event-only, see above).
 *      A SOFT_BOUNCE is treated the same way, for the same reason: a soft
 *      bounce means "temporarily undeliverable, the provider may still
 *      succeed on retry," not a final outcome for this recipient (spec §15's
 *      "never blanket-suppress on soft bounce" implies the same thing about
 *      status -- a soft bounce is not the terminal fact BOUNCED is meant to
 *      represent). Only HARD_BOUNCE ever writes BOUNCED to
 *      email_recipients.status. This was corrected after review: an earlier
 *      version applied BOUNCED for both classifications, which combined with
 *      rule 3's BOUNCED/DELIVERED mutual exclusivity would have permanently
 *      blocked a legitimate later DELIVERED for a provider that retries after
 *      a temporary failure. The event itself (with its bounce_classification)
 *      is still always recorded in email_webhook_events regardless.
 *   2. Out-of-order (spec §26): if the event's own `occurredAt` is OLDER than
 *      the last webhook event already applied to this recipient
 *      (`lastWebhookEventAt`), it is rejected as stale -- a late DEFERRED (or
 *      anything else) arriving after a DELIVERED must never downgrade it.
 *      An event with no `occurredAt` at all is treated as "now" (never
 *      considered stale) -- providers that don't supply a timestamp get no
 *      out-of-order protection, which is honest: there is nothing to compare.
 *   3. Terminal conflict (spec §25/§27): DELIVERED and BOUNCED (i.e. a HARD
 *      bounce) are mutually exclusive -- neither ever overwrites the other.
 *      COMPLAINED is the one exception allowed to supersede either (a
 *      complaint can legitimately arrive after delivery, spec §27) and is
 *      never itself superseded by anything once applied.
 *   4. Same-status re-application is a harmless idempotent no-op (still
 *      "applied", so the caller can still bump last_webhook_event_at/refresh
 *      the timestamp -- duplicate events must never be treated as errors).
 *
 * @param {{ currentStatus: string, lastWebhookEventAt: string|Date|null, normalizedType: "DELIVERED"|"BOUNCED"|"COMPLAINED"|"DEFERRED"|"UNKNOWN", bounceClassification?: "HARD_BOUNCE"|"SOFT_BOUNCE"|null, occurredAt: string|Date|null }} input
 * @returns {{ apply: boolean, nextStatus?: string, timestampField?: string, reason: string }}
 */
const evaluateRecipientTransition = ({ currentStatus, lastWebhookEventAt, normalizedType, bounceClassification, occurredAt }) => {
    if (normalizedType === "BOUNCED" && bounceClassification === "SOFT_BOUNCE") {
        return { apply: false, reason: "soft_bounce_is_not_a_recipient_outcome" };
    }
    const target = RECIPIENT_TARGET_STATUS[normalizedType];
    if (!target) {
        return { apply: false, reason: "event_type_is_not_a_recipient_outcome" };
    }

    if (occurredAt && lastWebhookEventAt) {
        const eventTime = new Date(occurredAt).getTime();
        const lastTime = new Date(lastWebhookEventAt).getTime();
        if (Number.isFinite(eventTime) && Number.isFinite(lastTime) && eventTime < lastTime) {
            return { apply: false, reason: "stale_out_of_order" };
        }
    }

    if (currentStatus === "COMPLAINED" && target !== "COMPLAINED") {
        return { apply: false, reason: "terminal_conflict_complained_is_final" };
    }
    if (currentStatus === "DELIVERED" && target === "BOUNCED") {
        return { apply: false, reason: "terminal_conflict_delivered_vs_bounced" };
    }
    if (currentStatus === "BOUNCED" && target === "DELIVERED") {
        return { apply: false, reason: "terminal_conflict_bounced_vs_delivered" };
    }

    return { apply: true, nextStatus: target, timestampField: TIMESTAMP_FIELD_BY_STATUS[target], reason: currentStatus === target ? "idempotent_replay" : "applied" };
};

/**
 * Derive the MESSAGE-level status from the set of its recipients' current
 * statuses (spec §28: "do not lose per-recipient truth... do not flatten
 * contradictory recipient outcomes into false certainty"). CANCELLED
 * recipients are excluded (they never had a chance to be delivered at all).
 * Deliberately never called for a message that hasn't reached a
 * provider-facing state yet (ACCEPTED/DELIVERED/PARTIALLY_DELIVERED/BOUNCED/
 * COMPLAINED/DELIVERY_UNKNOWN) -- the caller (webhookProcessor.service.js)
 * guards this before ever invoking it.
 *
 * @param {string[]} recipientStatuses
 * @returns {string|null} a valid email_messages.status value, or null to mean "leave the message status unchanged" (not enough new information)
 */
const deriveMessageStatus = (recipientStatuses) => {
    const considered = recipientStatuses.filter((s) => s !== "CANCELLED");
    if (considered.length === 0) return null;

    const total = considered.length;
    const delivered = considered.filter((s) => s === "DELIVERED").length;
    const bounced = considered.filter((s) => s === "BOUNCED").length;
    const complained = considered.filter((s) => s === "COMPLAINED").length;

    if (delivered === total) return "DELIVERED";
    if (bounced === total) return "BOUNCED";
    if (complained === total) return "COMPLAINED";
    // Any confirmed delivery mixed with anything else (still-pending,
    // bounced, or complained recipients) is honestly "partially delivered" --
    // the one frozen status designed exactly for a non-uniform outcome.
    if (delivered > 0) return "PARTIALLY_DELIVERED";
    // No confirmed delivery yet and outcomes are mixed/still incomplete
    // (e.g. one bounced, others still awaiting feedback) -- not enough to
    // commit the message to any single new status yet.
    return null;
};

module.exports = { evaluateRecipientTransition, deriveMessageStatus, RECIPIENT_TARGET_STATUS, TIMESTAMP_FIELD_BY_STATUS };
