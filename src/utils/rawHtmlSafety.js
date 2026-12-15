// Phase 13 hardening: RAW-mode email HTML (validators/emailRequest.js) is
// caller-composed content, not the controlled designer-block content
// TEMPLATE mode renders (designerSchema.js's blocks have no raw-HTML prop at
// all, by construction). Before this fix, RAW mode's only check was a single
// `/<\s*script\b/i` regex -- everything else (iframe/object/embed/form tags,
// javascript: URLs, inline on*="..." event-handler attributes) passed
// through untouched, relying entirely on the recipient's own mail client to
// neutralize it. Recipient mail clients vary widely in what they strip, so
// this is a real server-side gap for a SaaS platform composing mail on a
// caller's behalf.
//
// This is a REJECTION check, not a sanitizer: it never rewrites/strips
// content silently (which would risk quietly mangling a legitimate
// customer's HTML in a surprising way) -- a match is a 400 VALIDATION_ERROR
// with a clear reason, same as the pre-existing script check's own
// behavior, just covering the full prohibited list a raw HTML email should
// never contain.
//
// Deliberately simple, explicit pattern checks rather than a general HTML
// sanitizer library: the prohibited set is small, fixed, and well-known
// (script/iframe/object/embed/form, javascript: URLs, event-handler
// attributes) -- a real sanitizer is an allowlist tool built for a different
// job (rendering trusted HTML fragments into a page), and configuring one to
// behave as a narrow blocklist here would be more surface area, not less.
const DANGEROUS_TAGS = ["script", "iframe", "object", "embed", "form"];
const DANGEROUS_TAG_RE = new RegExp(`<\\s*/?\\s*(?:${DANGEROUS_TAGS.join("|")})\\b`, "i");
// Matches javascript: as an attribute VALUE (href="javascript:...", src=...,
// background=..., etc.), not merely the substring anywhere in the document
// (which would false-positive on the literal text "see javascript: MDN docs").
const JAVASCRIPT_URL_RE = /=\s*(['"])\s*javascript:/i;
// Matches on<word>= as an HTML attribute (onclick=, onerror=, onmouseover=,
// ...) -- checked as "on" + letters immediately before "=" to avoid
// false-positing on ordinary words like "button=" or "reason=".
const EVENT_HANDLER_ATTR_RE = /\bon[a-z]+\s*=\s*['"]/i;

/**
 * @param {string} html
 * @returns {string|null} a human-readable reason if unsafe content was found, else null
 */
const findUnsafeRawHtmlReason = (html) => {
    if (typeof html !== "string" || html.length === 0) return null;
    if (DANGEROUS_TAG_RE.test(html)) return "script/iframe/object/embed/form elements are not allowed";
    if (JAVASCRIPT_URL_RE.test(html)) return "javascript: URLs are not allowed";
    if (EVENT_HANDLER_ATTR_RE.test(html)) return "inline event-handler attributes (onclick, onerror, ...) are not allowed";
    return null;
};

module.exports = { findUnsafeRawHtmlReason, DANGEROUS_TAGS };
