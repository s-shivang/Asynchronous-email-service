// Public webhook ingress business logic (spec §4-12). Called by
// webhookIngestion.controller.js, which owns the HTTP-shape concerns
// (raw-body capture, size limit, content-type). This file owns: resolving
// ownership from the URL's provider_config_id (never trusting anything the
// body claims, spec §53), verification, and durable persistence BEFORE any
// processing (spec §9) -- actual state-machine processing happens later,
// asynchronously, in webhookProcessor.service.js.
const { AppError } = require("../errors/AppError");
const { createRepositories } = require("../repositories");
const { createCredentialEncryption } = require("../security/credentialEncryption");
const { loadEncryptionKeyring } = require("../security/encryptionKeyring");
const { fingerprintEvent } = require("../webhooks/webhookIdempotency");

// Never persisted, never logged (spec §10): a request's own transport-level
// headers that could carry credentials/session material. Only a small,
// explicitly-safe subset survives into headers_safe.
const SAFE_HEADER_ALLOWLIST = ["content-type", "user-agent", "x-request-id"];
const safeHeadersOf = (headers) => Object.fromEntries(SAFE_HEADER_ALLOWLIST.filter((h) => headers[h] !== undefined).map((h) => [h, String(headers[h]).slice(0, 500)]));

/**
 * @param {{ env: object, logger: object, db: object, repositories?: object, webhookRegistry: object }} deps
 */
const createWebhookIngestionService = ({ env, logger, db, repositories = createRepositories(), webhookRegistry }) => {
    const credentialEncryption = createCredentialEncryption(loadEncryptionKeyring(env));

    /**
     * @param {{ providerCodeFromUrl: string, providerConfigId: string, rawBody: Buffer, headers: Record<string,string> }} input
     * @returns {Promise<{ status: number, body: object }>}
     */
    const ingest = async ({ providerCodeFromUrl, providerConfigId, rawBody, headers }) => {
        if (rawBody.length > env.EMAIL_WEBHOOK_MAX_PAYLOAD_BYTES) {
            throw new AppError("PAYLOAD_TOO_LARGE", "Webhook payload exceeds the configured size limit", { status: 413 });
        }

        // Ownership resolved from the URL's provider_config_id ALONE (spec
        // §53) -- ID lookup with no tenant/org filter, because the row
        // itself IS how tenant/org are established here (see
        // providerConfig.repository.js#findByIdForWebhookUnscoped's own
        // comment for why this is the one legitimate exception to this
        // service's usual tenant-scoping rule).
        const providerConfig = await repositories.providerConfigs.findByIdForWebhookUnscoped(db, { id: providerConfigId });
        if (!providerConfig || providerConfig.provider_code !== providerCodeFromUrl || !providerConfig.active) {
            // Flat 404 either way -- never reveal WHY (wrong provider code,
            // archived, or simply doesn't exist are indistinguishable to the caller).
            throw AppError.notFound("Not found");
        }

        const adapter = webhookRegistry.resolve(providerCodeFromUrl);
        if (!adapter) {
            // Also covers: this provider_code has no webhook channel at all
            // (SMTP, spec §3), or (the 'test' adapter) this environment is
            // production (providerWebhook.registry.js's own gate) -- both
            // cases are a flat 404, never a more specific error that would
            // hint at why.
            throw AppError.notFound("Not found");
        }

        if (!providerConfig.webhook_secret_encrypted) {
            logger.warn("webhook.no_secret_configured", { providerConfigId: providerConfig.id, providerCode: providerCodeFromUrl });
            throw AppError.notFound("Not found");
        }
        const webhookSecret = credentialEncryption.decrypt(providerConfig.webhook_secret_encrypted);

        let verified;
        try {
            verified = adapter.verifyWebhook({ rawBody, headers }, { webhookSecret });
        } catch (error) {
            logger.warn("webhook.verification_error", { providerConfigId: providerConfig.id, providerCode: providerCodeFromUrl, error: error.message });
            throw AppError.unauthenticated("Webhook verification failed");
        }
        if (!verified) {
            // Deliberately NOT persisted (spec §52: never trust ownership
            // from payload alone, and an unverified request could be a
            // malicious probe -- storing arbitrary unauthenticated payloads
            // has no audit value and is its own write-amplification risk).
            // Still observable (spec §59 "verification failures" metric) via
            // this log line, which never includes the payload itself.
            logger.warn("webhook.verification_failed", { providerConfigId: providerConfig.id, providerCode: providerCodeFromUrl });
            throw AppError.unauthenticated("Webhook verification failed");
        }

        let rawEvents;
        try {
            rawEvents = adapter.parseWebhook({ rawBody, headers });
        } catch (error) {
            logger.warn("webhook.parse_failed", { providerConfigId: providerConfig.id, providerCode: providerCodeFromUrl, error: error.message });
            throw AppError.validation("Malformed webhook payload");
        }

        const headersSafe = safeHeadersOf(headers);
        const persisted = [];
        for (const rawEvent of rawEvents) {
            const normalized = adapter.normalizeWebhookEvent(rawEvent);
            const fingerprint = fingerprintEvent({
                providerCode: providerCodeFromUrl,
                externalEventId: normalized.externalEventId,
                eventType: normalized.eventType,
                externalMessageId: normalized.externalMessageId,
                recipientEmail: normalized.recipientEmail,
                occurredAt: normalized.occurredAt,
            });

            // Store BEFORE any processing (spec §9) -- this INSERT (with its
            // ON CONFLICT DO NOTHING idempotency guard) is the entire
            // durability guarantee; nothing else about this request needs to
            // succeed for the event to be safely, permanently recorded.
            const { row, duplicate } = await repositories.webhookEvents.insertReceived(db, {
                providerCode: providerCodeFromUrl,
                providerConfigId: providerConfig.id,
                tenantId: providerConfig.tenant_id,
                organizationId: providerConfig.organization_id,
                externalEventId: normalized.externalEventId,
                fingerprint,
                externalMessageId: normalized.externalMessageId,
                eventType: normalized.eventType,
                normalizedType: normalized.normalizedType,
                bounceClassification: normalized.bounceClassification,
                recipientEmail: normalized.recipientEmail,
                occurredAt: normalized.occurredAt,
                verified: true,
                payload: normalized.safePayload,
                headersSafe,
                actorType: "WEBHOOK",
            });
            persisted.push({ id: row.id, duplicate });
            logger.info(duplicate ? "webhook_event.duplicate" : "webhook_event.received", { webhookEventId: row.id, providerConfigId: providerConfig.id, providerCode: providerCodeFromUrl, normalizedType: normalized.normalizedType, duplicate });
        }

        // Acknowledge once every event in this delivery is durably stored
        // (spec §9/§12) -- processing itself happens asynchronously
        // (email-webhook-processor role), so this response never depends on
        // it succeeding.
        return { status: 200, body: { success: true, data: { received: persisted.length, events: persisted } } };
    };

    return { ingest };
};

module.exports = { createWebhookIngestionService };
