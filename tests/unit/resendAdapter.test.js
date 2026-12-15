// Workstream 4: Resend send adapter. A fake fetchImpl avoids any real
// network call (mirrors smtpAdapter.test.js's fake-transport approach) --
// this exercises request construction, response translation, and error
// normalization end to end without hitting api.resend.com.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("stream");
const { createResendAdapter } = require("../../src/providers/resend/resend.adapter");
const { ProviderError } = require("../../src/providers/provider.errors");

const RECIPIENTS = [{ email: "a@example.com", type: "TO" }];
const baseContext = (overrides = {}) => ({
    config: { apiKey: "re_test_key_1234567890" },
    from: { email: "from@example.com" },
    subject: "Hi",
    html: "<p>hi</p>",
    text: "hi",
    recipients: RECIPIENTS,
    emailId: "email-1",
    attachments: [],
    ...overrides,
});

const jsonResponse = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
});

test("send() posts to /emails with Bearer auth, the Idempotency-Key set to emailId, and returns providerMessageId", async () => {
    let seenUrl;
    let seenOptions;
    const fetchImpl = async (url, options) => {
        seenUrl = url;
        seenOptions = options;
        return jsonResponse(200, { id: "resend-msg-1" });
    };
    const adapter = createResendAdapter({ fetchImpl });
    const result = await adapter.send(baseContext());

    assert.equal(seenUrl, "https://api.resend.com/emails");
    assert.equal(seenOptions.headers.Authorization, "Bearer re_test_key_1234567890");
    assert.equal(seenOptions.headers["Idempotency-Key"], "email-1");
    const body = JSON.parse(seenOptions.body);
    assert.equal(body.from, "from@example.com");
    assert.deepEqual(body.to, ["a@example.com"]);
    assert.equal(body.subject, "Hi");

    assert.equal(result.status, "SUCCESS");
    assert.equal(result.providerMessageId, "resend-msg-1");
    assert.deepEqual(result.acceptedRecipients, [{ email: "a@example.com" }]);
    assert.deepEqual(result.rejectedRecipients, []);
});

test("a displayName is formatted as 'Name <email>' in the from field", async () => {
    let seenBody;
    const fetchImpl = async (url, options) => {
        seenBody = JSON.parse(options.body);
        return jsonResponse(200, { id: "x" });
    };
    const adapter = createResendAdapter({ fetchImpl });
    await adapter.send(baseContext({ from: { email: "from@example.com", displayName: "Triostack" } }));
    assert.equal(seenBody.from, "Triostack <from@example.com>");
});

test("CC/BCC recipients are grouped correctly and omitted entirely when empty", async () => {
    let seenBody;
    const fetchImpl = async (url, options) => {
        seenBody = JSON.parse(options.body);
        return jsonResponse(200, { id: "x" });
    };
    const adapter = createResendAdapter({ fetchImpl });
    await adapter.send(
        baseContext({
            recipients: [
                { email: "to@example.com", type: "TO" },
                { email: "cc@example.com", type: "CC" },
                { email: "bcc@example.com", type: "BCC" },
            ],
        })
    );
    assert.deepEqual(seenBody.to, ["to@example.com"]);
    assert.deepEqual(seenBody.cc, ["cc@example.com"]);
    assert.deepEqual(seenBody.bcc, ["bcc@example.com"]);

    let seenBody2;
    const fetchImpl2 = async (url, options) => {
        seenBody2 = JSON.parse(options.body);
        return jsonResponse(200, { id: "x" });
    };
    const adapter2 = createResendAdapter({ fetchImpl: fetchImpl2 });
    await adapter2.send(baseContext());
    assert.equal(seenBody2.cc, undefined);
    assert.equal(seenBody2.bcc, undefined);
});

test("attachments are base64-encoded from getStream() and included in the request body", async () => {
    let seenBody;
    const fetchImpl = async (url, options) => {
        seenBody = JSON.parse(options.body);
        return jsonResponse(200, { id: "x" });
    };
    const adapter = createResendAdapter({ fetchImpl });
    await adapter.send(
        baseContext({
            attachments: [{ filename: "invoice.pdf", contentType: "application/pdf", disposition: "ATTACHMENT", contentId: null, getStream: async () => Readable.from([Buffer.from("pdf-bytes")]) }],
        })
    );
    assert.equal(seenBody.attachments.length, 1);
    assert.equal(seenBody.attachments[0].filename, "invoice.pdf");
    assert.equal(Buffer.from(seenBody.attachments[0].content, "base64").toString("utf8"), "pdf-bytes");
});

test("a non-2xx response is normalized to a ProviderError carrying httpStatus (never a raw fetch Response)", async () => {
    const fetchImpl = async () => jsonResponse(429, { name: "rate_limit_exceeded", message: "too many requests" });
    const adapter = createResendAdapter({ fetchImpl });
    await assert.rejects(adapter.send(baseContext()), (error) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.httpStatus, 429);
        return true;
    });
});

test("an invalid API key (401) is classified INVALID_PROVIDER_CONFIG", async () => {
    const fetchImpl = async () => jsonResponse(401, { name: "invalid_api_key", message: "invalid API key" });
    const adapter = createResendAdapter({ fetchImpl });
    await assert.rejects(adapter.send(baseContext()), (error) => {
        assert.equal(error.type, "INVALID_PROVIDER_CONFIG");
        return true;
    });
});

test("a network-level failure (fetch throws) is ambiguous, never guessed as retryable or permanent", async () => {
    const fetchImpl = async () => {
        throw new Error("ECONNRESET");
    };
    const adapter = createResendAdapter({ fetchImpl });
    await assert.rejects(adapter.send(baseContext()), (error) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.ambiguous, true);
        return true;
    });
});

test("stored config that fails validation (e.g. missing apiKey) is a PERMANENT/INVALID_PROVIDER_CONFIG failure, never a crash", async () => {
    const adapter = createResendAdapter({ fetchImpl: async () => jsonResponse(200, { id: "x" }) });
    await assert.rejects(adapter.send(baseContext({ config: {} })), (error) => {
        assert.equal(error.type, "INVALID_PROVIDER_CONFIG");
        return true;
    });
});

test("testConnection() calls GET /domains and succeeds on a 2xx response", async () => {
    let seenUrl;
    let seenMethod;
    const fetchImpl = async (url, options) => {
        seenUrl = url;
        seenMethod = options.method;
        return jsonResponse(200, { data: [] });
    };
    const adapter = createResendAdapter({ fetchImpl });
    const result = await adapter.testConnection({ apiKey: "re_test_key_1234567890" });
    assert.equal(seenUrl, "https://api.resend.com/domains");
    assert.equal(seenMethod, "GET");
    assert.deepEqual(result, { success: true });
});

test("getCapabilities() reports the full Workstream 4 capability set for a real API provider", () => {
    const adapter = createResendAdapter({ fetchImpl: async () => jsonResponse(200, {}) });
    assert.deepEqual(adapter.getCapabilities(), {
        supports_webhooks: true,
        supports_delivery_events: true,
        supports_complaints: true,
        supports_bounces: true,
        supports_attachments: true,
        supports_custom_sender: true,
        supports_message_id: true,
    });
});
