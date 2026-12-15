const crypto = require("crypto");
const { HEADERS, isValidRequestId } = require("../validators/internalHeaders");

// Correlation id for every request: reuse a well-formed X-Request-Id from
// the caller (the BFF forwards the browser's or generates one), otherwise
// mint a UUID. Always echoed back in the response so callers can quote it.
const requestId = () => (req, res, next) => {
    const incoming = req.headers[HEADERS.REQUEST_ID];
    const candidate = Array.isArray(incoming) ? incoming[0] : incoming;
    req.requestId = isValidRequestId(candidate) ? candidate : crypto.randomUUID();
    res.setHeader("X-Request-Id", req.requestId);
    next();
};

module.exports = { requestId };
