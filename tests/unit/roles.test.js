const test = require("node:test");
const assert = require("node:assert/strict");
const { getRole, ROLES } = require("../../src/roles");

test("all six runtime roles are registered and expose start()", () => {
    assert.deepEqual(Object.keys(ROLES), ["email-api", "email-outbox", "email-worker", "email-reconciliation", "email-webhook-processor", "email-bulk-worker"]);
    for (const name of Object.keys(ROLES)) assert.equal(typeof getRole(name).start, "function");
});

test("unknown role fails fast with a helpful message", () => {
    assert.throws(() => getRole("email-mailer"), /Unsupported PROCESS_ROLE "email-mailer". Supported roles: email-api, email-outbox, email-worker, email-reconciliation, email-webhook-processor, email-bulk-worker/);
});
