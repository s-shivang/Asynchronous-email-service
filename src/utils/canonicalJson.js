const crypto = require("crypto");

/**
 * Deterministic JSON: object keys sorted recursively, arrays kept in order,
 * undefined properties dropped (as JSON.stringify does). Used for
 * idempotency fingerprints so two requests with the same logical content
 * hash identically regardless of key order or whitespace.
 */
const canonicalize = (value) => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(canonicalize);
    const out = {};
    for (const key of Object.keys(value).sort()) {
        if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
};

const canonicalJson = (value) => JSON.stringify(canonicalize(value));

const sha256Hex = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

const hashCanonical = (value) => sha256Hex(canonicalJson(value));

module.exports = { canonicalize, canonicalJson, sha256Hex, hashCanonical };
