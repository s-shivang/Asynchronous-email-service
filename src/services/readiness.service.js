const { withTimeout } = require("../utils/withTimeout");

/**
 * Aggregates dependency probes for GET /ready. Each check is either a plain
 * function (required -- failing it flips `ready: false`, the default and
 * only behavior before Phase 13) or `{ check: fn, required: false }` for a
 * dependency this ROLE can genuinely operate without (currently only
 * email-api's Redis/queues checks -- see api.role.js's own comment: the API
 * commits to PostgreSQL and stays available through a Redis outage BY
 * DESIGN, so `/ready` must not report unready and pull it out of rotation
 * for exactly the condition its architecture is built to tolerate). A
 * failing optional check still appears in `checks`/is still logged -- it
 * only doesn't affect the overall `ready` verdict, so operators can still
 * see "redis: false" in a degraded-but-serving state.
 *
 * @param {{ checks: Record<string, (() => Promise<unknown>) | { check: () => Promise<unknown>, required?: boolean }>, timeoutMs: number, logger: object }} deps
 */
const createReadinessService = ({ checks, timeoutMs, logger }) => {
    const names = Object.keys(checks);
    const normalized = Object.fromEntries(
        names.map((name) => {
            const entry = checks[name];
            return typeof entry === "function" ? [name, { check: entry, required: true }] : [name, { check: entry.check, required: entry.required !== false }];
        })
    );

    const check = async () => {
        const results = await Promise.all(
            names.map(async (name) => {
                try {
                    await withTimeout(Promise.resolve().then(() => normalized[name].check()), timeoutMs, `readiness:${name}`);
                    return { name, ok: true, required: normalized[name].required };
                } catch (error) {
                    return { name, ok: false, required: normalized[name].required, error };
                }
            })
        );

        const summary = {};
        const failures = {};
        for (const result of results) {
            summary[result.name] = result.ok;
            if (!result.ok) failures[result.name] = result.error;
        }

        // Only a REQUIRED check's failure makes the role unready -- an
        // optional check that's down still shows up in `checks`/`failures`
        // for operator visibility, it just doesn't pull this role out of
        // rotation.
        const ready = results.every((r) => r.ok || !r.required);
        if (Object.keys(failures).length > 0) {
            logger.warn("readiness.failed", {
                ready,
                checks: summary,
                failures: Object.fromEntries(Object.entries(failures).map(([k, e]) => [k, e && e.message])),
            });
        }
        return { ready, checks: summary };
    };

    return { check, names };
};

module.exports = { createReadinessService };
