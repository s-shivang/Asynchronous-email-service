const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { buildSendEmailSchema, normalizeRecipients, buildLogicalDefinition } = require("../../src/validators/emailRequest");
const { parseEmailAddress } = require("../../src/utils/emailAddress");
const { hashCanonical, canonicalJson } = require("../../src/utils/canonicalJson");
const { testEnvSource } = require("../support/env");

const env = loadEnv({ source: testEnvSource({ EMAIL_MAX_RECIPIENTS_PER_MESSAGE: "5", EMAIL_MAX_TEMPLATE_DATA_BYTES: "1024" }), loadDotenv: false });
const schema = buildSendEmailSchema(env);

const base = () => ({
    event_code: "payment.received",
    template_code: "payment_received",
    recipients: [{ type: "to", email: "customer@example.com" }],
    data: { customer_name: "Rahul", amount: 12500 },
    priority: "transactional",
});

const issuesOf = (body) => {
    const result = schema.safeParse(body);
    assert.equal(result.success, false);
    return result.error.issues.map((i) => `${i.path.join(".")}:${i.message}`);
};

test("valid template request parses with defaults and normalized recipients", () => {
    const result = schema.safeParse({ ...base(), priority: undefined, recipients: [{ type: "TO", email: "  Customer@Example.COM " }] });
    assert.equal(result.success, true);
    assert.equal(result.data.priority, "transactional");
    assert.equal(result.data.classification, "STANDARD");
    assert.equal(result.data.recipients[0].type, "to");
    assert.equal(result.data.recipients[0].email.normalized, "customer@example.com");
    assert.equal(result.data.recipients[0].email.address, "Customer@Example.COM");
});

test("email syntax validation", () => {
    for (const bad of ["", " ", "plain", "a@b", "a@b.", "@example.com", "a b@example.com", "a@exa mple.com", "ünicode@example.com", "a@-bad.com", `${"x".repeat(65)}@example.com`, "a..b@example.com"]) {
        assert.equal(parseEmailAddress(bad).ok, false, `expected invalid: "${bad}"`);
    }
    for (const good of ["a@b.co", "first.last+tag@sub.example.org", "UPPER@EXAMPLE.COM"]) {
        assert.equal(parseEmailAddress(good).ok, true, good);
    }
    assert.equal(parseEmailAddress("UPPER@EXAMPLE.COM").normalized, "upper@example.com");
});

test("recipient validation: empty, invalid email, unsupported type, no TO, too many", () => {
    assert.ok(issuesOf({ ...base(), recipients: [] }).some((i) => i.includes("at least one recipient")));
    assert.ok(issuesOf({ ...base(), recipients: [{ type: "to", email: "nope" }] }).some((i) => i.startsWith("recipients.0.email")));
    assert.ok(issuesOf({ ...base(), recipients: [{ type: "from", email: "a@b.co" }] }).some((i) => i.includes("type must be one of")));
    assert.ok(issuesOf({ ...base(), recipients: [{ type: "cc", email: "a@b.co" }] }).some((i) => i.includes("'to' recipient")));
    const many = Array.from({ length: 6 }, (_, i) => ({ type: "to", email: `r${i}@example.com` }));
    assert.ok(issuesOf({ ...base(), recipients: many }).some((i) => i.includes("at most 5 recipients")));
});

test("priority, codes, classification and content-mode rules", () => {
    assert.ok(issuesOf({ ...base(), priority: "bulk" }).some((i) => i.startsWith("priority:")));
    assert.ok(issuesOf({ ...base(), priority: "urgent" }).some((i) => i.startsWith("priority:")));
    assert.ok(issuesOf({ ...base(), event_code: "Payment Received!" }).some((i) => i.startsWith("event_code:")));
    assert.ok(issuesOf({ ...base(), template_code: "Payment-Received" }).some((i) => i.startsWith("template_code:")));
    assert.ok(issuesOf({ ...base(), classification: "BULK" }).some((i) => i.startsWith("classification:")));
    assert.ok(issuesOf({ ...base(), subject: "x", html: "<p>x</p>" }).some((i) => i.includes("cannot be combined")));
    const { template_code, ...noTemplate } = base();
    assert.ok(template_code);
    assert.ok(issuesOf(noTemplate).some((i) => i.includes("either template_code or subject")));
    assert.ok(issuesOf({ ...noTemplate, subject: "Hello" }).some((i) => i.includes("html or text is required")));
    assert.ok(issuesOf({ ...noTemplate, subject: "Hello", html: "<script>alert(1)</script>" }).some((i) => i.includes("not allowed")));
    assert.equal(schema.safeParse({ ...noTemplate, subject: "Hello", text: "hi" }).success, true);
});

// Phase 13 hardening: RAW html was previously checked only for <script> --
// widened to iframe/object/embed/form, javascript: URLs, and inline
// event-handler attributes (the reviewer-identified gap: recipients' mail
// clients vary in what they strip, so relying on them alone is a real
// server-side gap for a SaaS platform composing mail on a caller's behalf).
test("RAW html rejects the full unsafe-content set, not just <script>", () => {
    const { template_code, ...noTemplate } = base();
    assert.ok(template_code);
    const rejects = (html) => assert.ok(issuesOf({ ...noTemplate, subject: "Hello", html }).some((i) => i.includes("not allowed")), html);
    rejects("<iframe src='https://evil.example'></iframe>");
    rejects("<object data='https://evil.example'></object>");
    rejects("<embed src='https://evil.example'>");
    rejects("<form action='https://evil.example'><input></form>");
    rejects("<a href=\"javascript:alert(1)\">click</a>");
    rejects("<img src=\"x\" onerror=\"alert(1)\">");
    rejects("<body onload='alert(1)'>hi</body>");
});

test("RAW html accepts ordinary safe HTML with links, images, and inline styles", () => {
    const { template_code, ...noTemplate } = base();
    assert.ok(template_code);
    const accepted = schema.safeParse({
        ...noTemplate,
        subject: "Hello",
        html: "<div style=\"color:#333\"><p>Hi <b>there</b>, see <a href=\"https://example.com/reason\">this</a></p><img src=\"https://example.com/a.png\" alt=\"x\"></div>",
    });
    assert.equal(accepted.success, true);
});

test("scope and credential fields are rejected by the strict schema", () => {
    for (const extra of [{ tenant_id: "1" }, { organization_id: "1" }, { user_id: "1" }, { password: "x" }, { smtp: {} }, { from: "a@b.co" }]) {
        const issues = issuesOf({ ...base(), ...extra });
        assert.ok(issues.some((i) => i.includes("Unrecognized key")), JSON.stringify(extra));
    }
});

test("data payload: size limit, forbidden keys, non-plain objects", () => {
    assert.ok(issuesOf({ ...base(), data: { pad: "x".repeat(2000) } }).some((i) => i.includes("exceeds 1024 bytes")));
    assert.ok(issuesOf({ ...base(), data: JSON.parse('{"__proto__": {"polluted": true}}') }).some((i) => i.includes("forbidden key")));
    assert.ok(issuesOf({ ...base(), data: { nested: { constructor: 1 } } }).some((i) => i.includes("forbidden key")));
    assert.ok(issuesOf({ ...base(), data: [1, 2] }).length > 0);
    assert.ok(issuesOf({ ...base(), data: "text" }).length > 0);
    let deep = {};
    let cursor = deep;
    for (let i = 0; i < 20; i += 1) {
        cursor.n = {};
        cursor = cursor.n;
    }
    assert.ok(issuesOf({ ...base(), data: deep }).some((i) => i.includes("nesting deeper")));
    assert.equal(schema.safeParse({ ...base(), data: { list: [1, "a", null, { ok: true }] } }).success, true);
});

test("ids are BIGINT strings; reply_to normalized; metadata bounded", () => {
    const ok = schema.safeParse({ ...base(), sender_identity_id: 9223372036854775807n.toString(), provider_config_id: 7, reply_to: "Reply@Example.com" });
    assert.equal(ok.success, true);
    assert.equal(ok.data.sender_identity_id, "9223372036854775807");
    assert.equal(ok.data.provider_config_id, "7");
    assert.equal(ok.data.reply_to.normalized, "reply@example.com");
    assert.ok(issuesOf({ ...base(), sender_identity_id: "abc" }).some((i) => i.startsWith("sender_identity_id")));
    assert.ok(issuesOf({ ...base(), metadata: { pad: "x".repeat(5000) } }).some((i) => i.includes("metadata exceeds")));
});

// Phase 14 (attachments): the request schema accepts ONLY storage_object_id,
// disposition, content_id -- never filename/mime/size/url (spec 1.2:
// "Do not trust browser-supplied filename/MIME/size/storage path").
test("attachments: valid storage_object_id + disposition parses; unknown fields (filename/url/size/mime) are rejected", () => {
    const ok = schema.safeParse({ ...base(), attachments: [{ storage_object_id: "doc_12345", disposition: "ATTACHMENT" }] });
    assert.equal(ok.success, true);
    assert.equal(ok.data.attachments[0].storage_object_id, "doc_12345");
    assert.equal(ok.data.attachments[0].disposition, "ATTACHMENT");

    for (const extra of [{ filename: "x.pdf" }, { url: "https://example.com/x.pdf" }, { size: 100 }, { mime: "application/pdf" }, { storage_path: "/tmp/x" }]) {
        const issues = issuesOf({ ...base(), attachments: [{ storage_object_id: "doc_1", disposition: "ATTACHMENT", ...extra }] });
        assert.ok(issues.some((i) => i.includes("Unrecognized key")), JSON.stringify(extra));
    }
});

test("attachments: disposition defaults to ATTACHMENT; an INLINE attachment requires content_id", () => {
    const defaulted = schema.safeParse({ ...base(), attachments: [{ storage_object_id: "doc_1" }] });
    assert.equal(defaulted.success, true);
    assert.equal(defaulted.data.attachments[0].disposition, "ATTACHMENT");

    const inlineNoCid = schema.safeParse({ ...base(), attachments: [{ storage_object_id: "doc_1", disposition: "INLINE" }] });
    assert.equal(inlineNoCid.success, false);

    const inlineWithCid = schema.safeParse({ ...base(), attachments: [{ storage_object_id: "doc_1", disposition: "INLINE", content_id: "logo" }] });
    assert.equal(inlineWithCid.success, true);
});

test("attachments: a storage_object_id with disallowed characters (path-like or otherwise unsafe) is rejected", () => {
    for (const bad of ["../etc/passwd", "doc/with/slash", "doc with space", "doc<script>"]) {
        assert.equal(schema.safeParse({ ...base(), attachments: [{ storage_object_id: bad }] }).success, false, bad);
    }
});

test("attachments: more than EMAIL_MAX_ATTACHMENTS is rejected at the schema level", () => {
    const tooMany = Array.from({ length: env.EMAIL_MAX_ATTACHMENTS + 1 }, (_, i) => ({ storage_object_id: `doc_${i}` }));
    assert.ok(issuesOf({ ...base(), attachments: tooMany }).some((i) => i.includes("at most")));
});

test("attachments participate in the idempotency logical hash -- a different attachment set changes the hash", () => {
    const withAttachment = schema.parse({ ...base(), attachments: [{ storage_object_id: "doc_1" }] });
    const withoutAttachment = schema.parse(base());
    const h1 = hashCanonical(buildLogicalDefinition(withAttachment, normalizeRecipients(withAttachment.recipients).recipients));
    const h2 = hashCanonical(buildLogicalDefinition(withoutAttachment, normalizeRecipients(withoutAttachment.recipients).recipients));
    assert.notEqual(h1, h2);
});

test("normalizeRecipients: dedupe by normalized address, TO > CC > BCC precedence, first name kept", () => {
    const parsed = schema.parse({
        ...base(),
        recipients: [
            { type: "cc", email: "Dup@Example.com", name: "First" },
            { type: "to", email: "dup@example.com" },
            { type: "bcc", email: "DUP@EXAMPLE.COM", name: "Third" },
            { type: "to", email: "other@example.com" },
            { type: "to", email: "other@example.com", name: "Second Other" },
        ],
    });
    const { recipients, duplicatesDropped } = normalizeRecipients(parsed.recipients);
    assert.equal(duplicatesDropped, 3);
    assert.deepEqual(
        recipients.map((r) => [r.type, r.normalized, r.name]),
        [
            ["TO", "dup@example.com", "First"],
            ["TO", "other@example.com", null],
        ]
    );
    assert.equal(recipients[0].email, "dup@example.com"); // address form from the winning TO entry
});

test("logical definition hash is deterministic and ignores volatile/ordering differences", () => {
    const a = schema.parse({ ...base(), recipients: [{ type: "to", email: "b@example.com" }, { type: "cc", email: "A@example.com" }] });
    const b = schema.parse({ data: { amount: 12500, customer_name: "Rahul" }, priority: "transactional", template_code: "payment_received", event_code: "payment.received", recipients: [{ type: "cc", email: "a@example.com" }, { type: "to", email: "B@EXAMPLE.COM" }] });
    const ha = hashCanonical(buildLogicalDefinition(a, normalizeRecipients(a.recipients).recipients));
    const hb = hashCanonical(buildLogicalDefinition(b, normalizeRecipients(b.recipients).recipients));
    assert.equal(ha, hb);
    assert.match(ha, /^[0-9a-f]{64}$/);

    const c = schema.parse({ ...base(), data: { customer_name: "Rahul", amount: 12501 } });
    const hc = hashCanonical(buildLogicalDefinition(c, normalizeRecipients(c.recipients).recipients));
    assert.notEqual(ha, hc);

    // metadata is NOT part of the logical definition
    const d = schema.parse({ ...base(), metadata: { trace: "x" } });
    const hd = hashCanonical(buildLogicalDefinition(d, normalizeRecipients(d.recipients).recipients));
    const e = schema.parse(base());
    const he = hashCanonical(buildLogicalDefinition(e, normalizeRecipients(e.recipients).recipients));
    assert.equal(hd, he);

    assert.equal(canonicalJson({ b: 1, a: [{ z: 1, y: 2 }], u: undefined }), '{"a":[{"y":2,"z":1}],"b":1}');
});
