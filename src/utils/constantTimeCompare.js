const crypto = require("crypto");

// Both inputs are hashed to a fixed length before timingSafeEqual, so the
// comparison time does not depend on the length of the provided value either.
const digest = (value) => crypto.createHash("sha256").update(value, "utf8").digest();

/**
 * @param {unknown} provided
 * @param {unknown} expected
 * @returns {boolean}
 */
const constantTimeCompare = (provided, expected) => {
    if (typeof provided !== "string" || typeof expected !== "string" || expected.length === 0) {
        return false;
    }
    const equalDigest = crypto.timingSafeEqual(digest(provided), digest(expected));
    const equalLength = Buffer.byteLength(provided, "utf8") === Buffer.byteLength(expected, "utf8");
    return equalDigest && equalLength;
};

module.exports = { constantTimeCompare };
