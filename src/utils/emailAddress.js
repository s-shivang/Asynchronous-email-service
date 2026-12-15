// Email syntax + normalization used for recipients, reply-to and (later)
// sender identities and suppressions. ASCII only in V1; internationalized
// addresses are rejected rather than half-supported.
const LOCAL_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const MAX_TOTAL = 254;
const MAX_LOCAL = 64;

/**
 * @param {unknown} input
 * @returns {{ ok: true, address: string, normalized: string } | { ok: false, reason: string }}
 */
const parseEmailAddress = (input) => {
    if (typeof input !== "string") return { ok: false, reason: "must be a string" };
    const address = input.trim();
    if (!address) return { ok: false, reason: "must not be empty" };
    if (address.length > MAX_TOTAL) return { ok: false, reason: `must be at most ${MAX_TOTAL} characters` };
    if (/[^\x21-\x7E]/.test(address)) return { ok: false, reason: "must contain only printable ASCII without spaces" };

    const at = address.lastIndexOf("@");
    if (at <= 0 || at === address.length - 1) return { ok: false, reason: "must contain a local part and a domain" };
    const local = address.slice(0, at);
    const domain = address.slice(at + 1);

    if (local.length > MAX_LOCAL || !LOCAL_RE.test(local)) return { ok: false, reason: "has an invalid local part" };
    const labels = domain.split(".");
    if (labels.length < 2 || labels.some((label) => !LABEL_RE.test(label))) return { ok: false, reason: "has an invalid domain" };
    if (!/^[A-Za-z]{2,63}$/.test(labels[labels.length - 1])) return { ok: false, reason: "has an invalid top-level domain" };

    // Normalization rule (documented): whole address lower-cased. Mailbox
    // providers treat the local part case-insensitively in practice, and a
    // single canonical form is what makes dedupe and suppression reliable.
    return { ok: true, address, normalized: `${local.toLowerCase()}@${domain.toLowerCase()}` };
};

module.exports = { parseEmailAddress };
