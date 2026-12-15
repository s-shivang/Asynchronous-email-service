const test = require("node:test");
const assert = require("node:assert/strict");
const { createSmtpAdapter } = require("../../src/providers/smtp/smtp.adapter");
const { ProviderError } = require("../../src/providers/provider.errors");

const env = {
    SMTP_FROM_EMAIL: "noreply@example.com",
    SMTP_FROM_NAME: "Email Service",
};

test("smtp.adapter sends with centralized From address, splits TO/CC/BCC, and strips sensitive data from safeMetadata", async () => {
    let capturedMail;
    const fakeTransport = {
        get: () => ({
            sendMail: async (mail) => {
                capturedMail = mail;
                return {
                    messageId: "<msg-1@example.com>",
                    accepted: ["to@example.com", "cc@example.com"],
                    rejected: [],
                    response: "250 2.0.0 Ok: queued as XYZ",
                };
            },
        }),
    };

    const adapter = createSmtpAdapter({ env, transport: fakeTransport });
    const result = await adapter.send({
        replyTo: "reply@example.com",
        subject: "Welcome",
        html: "<p>Hello</p>",
        text: "Hello",
        recipients: [
            { type: "TO", email: "to@example.com" },
            { type: "CC", email: "cc@example.com" },
            { type: "BCC", email: "bcc@example.com" },
        ],
    });

    assert.deepEqual(capturedMail.from, { name: "Email Service", address: "noreply@example.com" });
    assert.deepEqual(capturedMail.to, ["to@example.com"]);
    assert.deepEqual(capturedMail.cc, ["cc@example.com"]);
    assert.deepEqual(capturedMail.bcc, ["bcc@example.com"]);
    assert.equal(capturedMail.replyTo, "reply@example.com");
    assert.equal(capturedMail.attachments, undefined);

    assert.equal(result.status, "SUCCESS");
    assert.equal(result.providerMessageId, "<msg-1@example.com>");
    assert.deepEqual(result.acceptedRecipients, [{ email: "to@example.com" }, { email: "cc@example.com" }]);
    assert.deepEqual(result.rejectedRecipients, []);
    assert.deepEqual(result.safeMetadata, {
        messageId: "<msg-1@example.com>",
        responseCode: "250",
        acceptedCount: 2,
        rejectedCount: 0,
    });
});

test("smtp.adapter normalizes transport errors into ProviderError", async () => {
    const fakeTransport = {
        get: () => ({
            sendMail: async () => {
                const err = new Error("550 5.1.1 user unknown");
                err.responseCode = 550;
                throw err;
            },
        }),
    };

    const adapter = createSmtpAdapter({ env, transport: fakeTransport });
    await assert.rejects(
        () => adapter.send({ subject: "Hi", text: "Hi", recipients: [{ type: "TO", email: "bad@example.com" }] }),
        (error) => error instanceof ProviderError && error.smtpCode === 550 && error.type === "INVALID_RECIPIENT"
    );
});
