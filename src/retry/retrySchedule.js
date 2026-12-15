// Frozen retry schedule (docs/architecture.md §9). Index i = delay in ms
// before ATTEMPT (i+1). Index 0 (attempt 1) is unused for scheduling --
// attempt 1 always runs immediately, right when the outbox first publishes.
//
//   SCHEDULE_MS[1] = delay before attempt 2  (~30s)
//   SCHEDULE_MS[2] = delay before attempt 3  (~2m)
//   SCHEDULE_MS[3] = delay before attempt 4  (~10m)
//   SCHEDULE_MS[4] = delay before attempt 5  (~30m)
//   SCHEDULE_MS[5] = delay before attempt 6  (~2h)
//
// This table is authoritative for the default EMAIL_RETRY_MAX_ATTEMPTS (6).
// If an operator raises EMAIL_RETRY_MAX_ATTEMPTS beyond the table's length,
// retryPolicy.js falls back to an exponential formula continuing from the
// table's last entry -- see its own header comment.
const SCHEDULE_MS = Object.freeze([0, 30000, 120000, 600000, 1800000, 7200000]);

module.exports = { SCHEDULE_MS };
