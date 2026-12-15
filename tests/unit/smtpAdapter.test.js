// Phase 14 (attachments): the SMTP adapter is the ONE place that translates
// the provider-neutral canonical attachment model into Nodemailer's own
// format -- a fake transport avoids any real network/DNS work here (that's
// covered by the real-Mailpit integration test).
const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("stream");
const { createSmtpAdapter } = require("../../src/providers/smtp/smtp.adapter");

const RECIPIENTS = [{ email: "a@example.com", type: "TO" }];
const baseContext = (overrides = {}) => ({
    config: { host: "127.0.0.1", port: 1025 },
    from: { email: "from@example.com" },
    subject: "Hi",
    html: "<p>hi</p>",
    text: "hi",
    recipients: RECIPIENTS,
    providerConfigId: "5",
    secretFingerprint: "fp",
    ...overrides,
});

const fakeTransportCache = (sendMail) => ({ getOrCreate: async () => ({ sendMail }) });

test("no attachments -> Nodemailer's attachments field is omitted entirely", async () => {
    let seen;
    const adapter = createSmtpAdapter({
        transportCache: fakeTransportCache(async (mail) => {
            seen = mail;
            return { accepted: [], rejected: [] };
        }),
    });
    await adapter.send(baseContext({ attachments: [] }));
    assert.equal(seen.attachments, undefined);
});

test("attachments are translated to Nodemailer's {filename, content, contentType, cid, contentDisposition} shape, content resolved from getStream()", async () => {
    let seen;
    const adapter = createSmtpAdapter({
        transportCache: fakeTransportCache(async (mail) => {
            seen = mail;
            return { accepted: [], rejected: [] };
        }),
    });
    const stream = Readable.from([Buffer.from("pdf-bytes")]);
    await adapter.send(
        baseContext({
            attachments: [{ filename: "invoice.pdf", contentType: "application/pdf", disposition: "ATTACHMENT", contentId: null, getStream: async () => stream }],
        })
    );
    assert.equal(seen.attachments.length, 1);
    assert.equal(seen.attachments[0].filename, "invoice.pdf");
    assert.equal(seen.attachments[0].contentType, "application/pdf");
    assert.equal(seen.attachments[0].content, stream);
    assert.equal(seen.attachments[0].contentDisposition, "attachment");
    assert.equal(seen.attachments[0].cid, undefined);
});

test("an INLINE attachment maps disposition to 'inline' and carries its cid", async () => {
    let seen;
    const adapter = createSmtpAdapter({
        transportCache: fakeTransportCache(async (mail) => {
            seen = mail;
            return { accepted: [], rejected: [] };
        }),
    });
    await adapter.send(
        baseContext({
            attachments: [{ filename: "logo.png", contentType: "image/png", disposition: "INLINE", contentId: "logo123", getStream: async () => Readable.from([Buffer.from("png")]) }],
        })
    );
    assert.equal(seen.attachments[0].contentDisposition, "inline");
    assert.equal(seen.attachments[0].cid, "logo123");
});

test("a getStream() failure surfaces as a normalized (retryable-default) send failure, never crashes the process", async () => {
    const adapter = createSmtpAdapter({ transportCache: fakeTransportCache(async () => ({ accepted: [], rejected: [] })) });
    await assert.rejects(
        adapter.send(
            baseContext({
                attachments: [{ filename: "x.pdf", contentType: "application/pdf", disposition: "ATTACHMENT", contentId: null, getStream: async () => { throw new Error("storage unreachable"); } }],
            })
        )
    );
});

test("multiple attachments are all resolved and forwarded in order", async () => {
    let seen;
    const adapter = createSmtpAdapter({
        transportCache: fakeTransportCache(async (mail) => {
            seen = mail;
            return { accepted: [], rejected: [] };
        }),
    });
    await adapter.send(
        baseContext({
            attachments: [
                { filename: "a.pdf", contentType: "application/pdf", disposition: "ATTACHMENT", contentId: null, getStream: async () => Readable.from([Buffer.from("a")]) },
                { filename: "b.png", contentType: "image/png", disposition: "INLINE", contentId: "b1", getStream: async () => Readable.from([Buffer.from("b")]) },
            ],
        })
    );
    assert.deepEqual(seen.attachments.map((a) => a.filename), ["a.pdf", "b.png"]);
});
