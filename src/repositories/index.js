const emails = require("./email.repository");
const recipients = require("./recipient.repository");
const attachments = require("./attachment.repository");
const outbox = require("./outbox.repository");
const idempotency = require("./idempotency.repository");
const statusTransitions = require("./statusTransition.repository");
const deliveryAttempts = require("./deliveryAttempt.repository");
const dlq = require("./dlq.repository");
const providerCatalog = require("./providerCatalog.repository");
const providerConfigs = require("./providerConfig.repository");
const senderIdentities = require("./senderIdentity.repository");
const templates = require("./template.repository");
const templateVersions = require("./templateVersion.repository");
const layouts = require("./layout.repository");
const webhookEvents = require("./webhookEvent.repository");
const suppressions = require("./suppression.repository");
const bulkJobs = require("./bulkJob.repository");
const bulkRecipients = require("./bulkRecipient.repository");
const bulkChunks = require("./bulkChunk.repository");

// One object so services (and tests that inject failures) share a single
// shape: repositories.<name>.<method>(client, args).
const createRepositories = (overrides = {}) => ({
    emails,
    recipients,
    attachments,
    outbox,
    idempotency,
    statusTransitions,
    deliveryAttempts,
    dlq,
    providerCatalog,
    providerConfigs,
    senderIdentities,
    templates,
    templateVersions,
    layouts,
    webhookEvents,
    suppressions,
    bulkJobs,
    bulkRecipients,
    bulkChunks,
    ...overrides,
});

module.exports = { createRepositories };
