// Central redaction applied to every structured log line. Keys are matched
// case-insensitively after stripping "-" and "_" so "Authorization",
// "smtp_password", "X-Api-Key" and "apiKey" are all caught. Values that look
// like bearer credentials or URLs with embedded passwords are scrubbed even
// when they sit under an innocuous key.
const REDACTED = "[REDACTED]";

const SECRET_KEY_FRAGMENTS = [
    "authorization",
    "password",
    "passwd",
    "secret",
    "token",
    "apikey",
    "accesskey",
    "privatekey",
    "credential",
    "cookie",
    "databaseurl",
    "redisurl",
    "connectionstring",
    "dsn",
    "encryptionkey",
];

const normalizeKey = (key) => String(key).toLowerCase().replace(/[-_\s]/g, "");

const isSecretKey = (key) => {
    const normalized = normalizeKey(key);
    return SECRET_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment));
};

const BEARER_RE = /\b(bearer|basic)\s+[A-Za-z0-9\-._~+/=]+/gi;
// scheme://user:password@host  ->  scheme://user:***@host
const URL_CREDENTIALS_RE = /(\w+:\/\/[^:/\s]+:)([^@/\s]+)(@)/g;

const redactString = (value) =>
    value.replace(BEARER_RE, `$1 ${REDACTED}`).replace(URL_CREDENTIALS_RE, `$1${REDACTED}$3`);

const redactError = (error, seen, depth) => ({
    name: error.name,
    message: redactString(String(error.message || "")),
    ...(error.code ? { code: error.code } : {}),
    ...(error.status ? { status: error.status } : {}),
    ...(error.stack ? { stack: redactString(String(error.stack)) } : {}),
    ...(error.cause ? { cause: redact(error.cause, seen, depth + 1) } : {}),
});

const MAX_DEPTH = 8;

function redact(value, seen = new WeakSet(), depth = 0) {
    if (value === null || value === undefined) return value;
    if (typeof value === "string") return redactString(value);
    if (typeof value !== "object") return value;
    if (depth > MAX_DEPTH) return "[TRUNCATED]";
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);

    if (value instanceof Error) return redactError(value, seen, depth);
    if (value instanceof Date) return value.toISOString();
    if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;
    if (Array.isArray(value)) return value.map((item) => redact(item, seen, depth + 1));

    const out = {};
    for (const [key, item] of Object.entries(value)) {
        out[key] = isSecretKey(key) ? (item === null || item === undefined ? item : REDACTED) : redact(item, seen, depth + 1);
    }
    return out;
}

/** postgres://user:pw@host:5440/db -> postgres://user:[REDACTED]@host:5440/db */
const describeUrl = (value) => {
    try {
        const url = new URL(String(value));
        const auth = url.username ? `${url.username}${url.password ? `:${REDACTED}` : ""}@` : "";
        return `${url.protocol}//${auth}${url.host}${url.pathname}${url.search}`;
    } catch {
        return REDACTED;
    }
};

module.exports = { redact, redactString, isSecretKey, describeUrl, REDACTED };
