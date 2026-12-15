// Sanitizes a filename that will be presented downstream (Content-Disposition
// header, storage snapshot) -- defense in depth. Even though the value
// comes from OUR OWN trusted storage/document service response, not
// directly from the client, that service's own metadata may itself
// originate from an end-user upload (see documentStorage.interface.js);
// this never trusts ANY filename as safe-as-is.
const DEFAULT_FILENAME = "attachment";
const MAX_LENGTH = 200;
// Strips path separators (both '/' and '\' -- a client on Windows-backed
// storage could otherwise smuggle a backslash-based traversal), ".."
// segments, control characters, and characters that are unsafe inside a
// Content-Disposition filename parameter.
const UNSAFE_CHARS_RE = /[\/\\<>:"|?*\x00-\x1f]/g;

/**
 * @param {unknown} rawFilename
 * @returns {string} a safe basename, never empty, never a path
 */
const sanitizeFilename = (rawFilename) => {
    let name = typeof rawFilename === "string" ? rawFilename : "";

    // Take only the last path segment, whichever separator style is used --
    // never permit a filesystem path supplied by any upstream source.
    name = name.split(/[\/\\]/).pop() || "";
    name = name.replace(UNSAFE_CHARS_RE, "_");
    // "." / ".." alone (post-strip) would be a hidden/traversal-adjacent
    // name -- never valid as a real attachment filename.
    name = name.replace(/^\.+$/, "");
    name = name.trim();

    if (!name) return DEFAULT_FILENAME;
    return name.slice(0, MAX_LENGTH);
};

module.exports = { sanitizeFilename, DEFAULT_FILENAME };
