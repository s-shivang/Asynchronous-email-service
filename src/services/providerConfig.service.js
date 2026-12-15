// Provider config CRUD + connection testing (Phase 4 spec §10-16). Every
// operation is scoped by tenant_id + organization_id; credentials are
// encrypted before they ever reach PostgreSQL and are never returned to a
// caller once stored (password_configured: true replaces the value).
const crypto = require("crypto");
const { AppError } = require("../errors/AppError");
const { createRepositories } = require("../repositories");
const { createCredentialEncryption } = require("../security/credentialEncryption");
const { loadEncryptionKeyring } = require("../security/encryptionKeyring");
const { fingerprintSecret, isSecretConfigured } = require("../security/secretFingerprint");
const { resolveConfigKit } = require("../providers/providerConfigKit.registry");
const { resolveAndValidateSmtpDestination, SmtpDestinationPolicyError } = require("../security/smtpDestinationPolicy");

/** Public-safe projection: never encrypted_config, never a decrypted secret. */
const presentConfig = (row) => ({
    id: row.id,
    tenant_id: row.tenant_id,
    organization_id: row.organization_id,
    provider_code: row.provider_code,
    display_name: row.display_name,
    priority: row.priority,
    active: row.active,
    is_default: row.is_default,
    // Phase 13 fix: derived from secret_fingerprint (already-stored, non-
    // secret metadata), never hard-coded true and never decrypted just to
    // answer this. Provider-neutral despite the field name (kept for
    // backward compat) -- "the provider's one secret credential is set",
    // whether that's an SMTP password or a Resend/SendGrid API key.
    password_configured: isSecretConfigured(row.secret_fingerprint),
    max_concurrency: row.max_concurrency,
    max_per_minute: row.max_per_minute,
    last_tested_at: row.last_tested_at,
    last_test_status: row.last_test_status,
    last_test_error_code: row.last_test_error_code,
    created_at: row.created_at,
    updated_at: row.updated_at,
});

/**
 * @param {{ env: object, logger: object, db: object, repositories?: object, providerRegistry: object, transportCache?: object }} deps
 */
const createProviderConfigService = ({ env, logger, db, repositories = createRepositories(), providerRegistry, transportCache }) => {
    const keyring = loadEncryptionKeyring(env);
    const credentialEncryption = createCredentialEncryption(keyring);
    // Phase 13 fix: fingerprintSecret's HMAC key -- reuses the same
    // long-lived secret credentials are already encrypted with (no new
    // required env var), decoded to raw bytes the same way credentialEncryption
    // does. See smtp.config.js's fingerprintSecret doc comment.
    // Workstream 3: keyed on the ACTIVE key specifically (not any old key
    // still in the ring) -- a fingerprint only needs to be internally
    // consistent for change-detection, and re-keying it to the active key on
    // every write means the rotation script's own re-encryption pass (which
    // calls this same active key) naturally refreshes it too.
    const secretFingerprintKey = keyring.keys.get(keyring.activeKeyId);

    const requireConfigKit = (providerCode) => {
        const kit = resolveConfigKit(providerCode);
        if (!kit) throw AppError.unprocessable(`provider_code "${providerCode}" is not supported`);
        return kit;
    };

    const encryptConfig = (kit, config) => ({
        encryptedConfig: credentialEncryption.encrypt(JSON.stringify(config)),
        encryptionKeyId: keyring.activeKeyId,
        secretFingerprint: fingerprintSecret(kit.secretValueOf(config), secretFingerprintKey),
    });

    /**
     * Phase 13 (SMTP host SSRF policy), generalized in Workstream 4: basic,
     * EARLY rejection at create/update time -- catches the obvious cases (a
     * literal prohibited IP, or a hostname that resolves ONLY to prohibited
     * addresses right now) with a clean, distinct SMTP_DESTINATION_NOT_ALLOWED
     * error. This is deliberately NOT authoritative: DNS can change after
     * the config is saved (smtp.internal.example -> public IP today,
     * 127.0.0.1 tomorrow), so the real enforcement is the connection-time
     * check in smtp.transportFactory.js/smtp.adapter.js, run again on every
     * actual send. A transient DNS failure here never blocks saving a
     * config -- only a definite policy violation (prohibited destination, or
     * a port outside the allowlist) does.
     *
     * Only providers whose config kit exposes `resolveHostPort` (i.e. carry
     * a caller-supplied network destination at all -- SMTP today) are
     * checked; an API provider like Resend has no such destination (a fixed,
     * hardcoded HTTPS host), so its kit omits `resolveHostPort` and this is
     * skipped entirely -- decided by the kit, never by a providerCode
     * conditional here.
     */
    const assertDestinationAllowedAtSaveTime = async (kit, value, { providerConfigId, tenantId, organizationId }) => {
        if (!kit.resolveHostPort) return;
        const { host, port } = kit.resolveHostPort(value);
        try {
            await resolveAndValidateSmtpDestination({ host, port, env, logger, context: { flow: "provider_config_save", providerConfigId, tenantId, organizationId } });
        } catch (error) {
            if (!(error instanceof SmtpDestinationPolicyError)) throw error;
            if (error.reason === "prohibited_destination" || error.reason === "port_not_allowed") {
                throw AppError.smtpDestinationNotAllowed();
            }
            // DNS didn't resolve (or resolved to nothing) right now -- not
            // authoritative at save time; let the connection-time check decide.
            logger.warn("provider_config.destination_check_inconclusive", { providerConfigId, tenantId, organizationId, reason: error.reason });
        }
    };

    const decryptConfig = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.providerConfigs.findByIdInScopeWithSecret(db, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Provider config not found");
        const kit = requireConfigKit(row.provider_code);
        let plaintext;
        try {
            plaintext = credentialEncryption.decrypt(row.encrypted_config);
        } catch {
            throw AppError.internal(new Error("stored provider credentials could not be decrypted"));
        }
        const validated = kit.validate(JSON.parse(plaintext));
        if (!validated.ok) throw AppError.internal(new Error("stored provider config is no longer valid"));
        return { row, config: validated.value, kit };
    };

    const create = async ({ scope, body }) => {
        const kit = requireConfigKit(body.provider_code);
        // No secret is a legitimate SMTP config (e.g. Mailpit's dev default
        // has no auth) -- each provider's own schema enforces whatever
        // shape it actually requires (smtp.config.js: username/password
        // together; resend.config.js: apiKey required), so nothing extra is
        // required here.
        const validated = kit.validate(body.config);
        if (!validated.ok) throw AppError.validation("Invalid provider config", validated.errors.map((message) => ({ path: "config", message })));
        await assertDestinationAllowedAtSaveTime(kit, validated.value, { tenantId: scope.tenantId, organizationId: scope.organizationId });

        const catalogEntry = await repositories.providerCatalog.findByCode(db, { providerCode: body.provider_code });
        if (!catalogEntry || !catalogEntry.active || !providerRegistry.supports(body.provider_code)) {
            throw AppError.unprocessable(`provider_code "${body.provider_code}" is not supported`);
        }

        const { encryptedConfig, encryptionKeyId, secretFingerprint } = encryptConfig(kit, validated.value);

        const row = await db.withTransaction(async (client) => {
            // Phase 13 fix: clear BEFORE insert, never after -- migration
            // 008's unique index enforces "at most one default per scope"
            // immediately (not deferred until COMMIT), so inserting a new
            // is_default=true row while an old one still exists would
            // violate it before this service ever got a chance to clear the
            // old one. Clearing first means there is never a moment with
            // two default rows, not even transiently.
            if (body.is_default) {
                await repositories.providerConfigs.clearDefaultInScopeExcept(client, { tenantId: scope.tenantId, organizationId: scope.organizationId });
            }
            const inserted = await repositories.providerConfigs.insert(client, {
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                userId: scope.userId,
                actorType: scope.actorType,
                providerCatalogId: catalogEntry.id,
                providerCode: body.provider_code,
                displayName: body.display_name,
                encryptedConfig,
                encryptionKeyId,
                secretFingerprint,
                priority: body.priority,
                active: body.active,
                isDefault: body.is_default,
                maxConcurrency: body.max_concurrency,
                maxPerMinute: body.max_per_minute,
            });
            return inserted;
        });

        logger.info("provider_config.created", { providerConfigId: row.id, tenantId: scope.tenantId, organizationId: scope.organizationId, providerCode: row.provider_code });
        return presentConfig(row);
    };

    const getById = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.providerConfigs.findByIdInScope(db, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Provider config not found");
        return presentConfig(row);
    };

    const list = async ({ tenantId, organizationId }) => {
        const rows = await repositories.providerConfigs.listInScope(db, { tenantId, organizationId });
        return rows.map(presentConfig);
    };

    /**
     * Workstream 4 (BFF/UI adapts to provider type): the catalog of
     * provider KINDS this deployment knows how to talk to, each with its
     * explicit capability flags (see provider.interface.js's
     * ProviderCapabilities typedef) -- exactly what a caller needs to decide
     * which config fields to render (SMTP: host/port/TLS/username/password;
     * an API provider: API key, webhook status) without hardcoding a
     * provider_code switch of its own. Global/not tenant-scoped, same as
     * the catalog table itself.
     */
    const listCatalog = async () => {
        const rows = await repositories.providerCatalog.listActive(db);
        return rows
            // The "test" provider is a dev/test-only synthetic fixture --
            // providerWebhook.registry.js already refuses to resolve its
            // webhook adapter in production regardless of catalog state;
            // this listing honors the same boundary so a production BFF/UI
            // never even offers it as an option.
            .filter((row) => row.provider_code !== "test" || env.NODE_ENV !== "production")
            .map((row) => ({ provider_code: row.provider_code, display_name: row.display_name, provider_type: row.provider_type, capabilities: row.capabilities }));
    };

    /**
     * PATCH semantics (spec §8): password omitted -> retains existing
     * secret; password supplied -> replaces it. Every other config field
     * follows the same merge-over-current-decrypted-value approach so a
     * partial body never silently wipes unrelated settings.
     */
    const update = async ({ id, scope, body }) => {
        const { row: existing, config: currentConfig, kit } = await decryptConfig({ id, tenantId: scope.tenantId, organizationId: scope.organizationId });

        let encryptedConfig;
        let encryptionKeyId;
        let secretFingerprint;
        if (body.config) {
            const merged = kit.mergeForUpdate(currentConfig, body.config);
            const validated = kit.validate(merged);
            if (!validated.ok) throw AppError.validation("Invalid provider config", validated.errors.map((message) => ({ path: "config", message })));
            await assertDestinationAllowedAtSaveTime(kit, validated.value, { providerConfigId: id, tenantId: scope.tenantId, organizationId: scope.organizationId });
            const encrypted = encryptConfig(kit, validated.value);
            encryptedConfig = encrypted.encryptedConfig;
            encryptionKeyId = encrypted.encryptionKeyId;
            secretFingerprint = encrypted.secretFingerprint;
            if (kit.secretValueOf(validated.value) !== kit.secretValueOf(currentConfig) && transportCache) transportCache.invalidate(existing.id);
        }

        const row = await db.withTransaction(async (client) => {
            // Phase 13 fix: clear other defaults BEFORE this row's own
            // UPDATE sets is_default=true -- same reasoning as create()
            // above. Excepting `id` here is safe even though this row
            // hasn't been updated yet: if it was already the default,
            // leaving it alone is correct; if it wasn't, clearing every
            // OTHER default and then setting this one is exactly the
            // intended effect either way.
            if (body.is_default === true) {
                await repositories.providerConfigs.clearDefaultInScopeExcept(client, { tenantId: scope.tenantId, organizationId: scope.organizationId, exceptId: id });
            }
            const updated = await repositories.providerConfigs.updateInScope(client, {
                id,
                tenantId: scope.tenantId,
                organizationId: scope.organizationId,
                displayName: body.display_name,
                encryptedConfig,
                encryptionKeyId,
                secretFingerprint,
                priority: body.priority,
                active: body.active,
                isDefault: body.is_default,
                maxConcurrency: body.max_concurrency,
                maxPerMinute: body.max_per_minute,
            });
            if (!updated) throw AppError.notFound("Provider config not found");
            return updated;
        });

        logger.info("provider_config.updated", { providerConfigId: row.id, tenantId: scope.tenantId, organizationId: scope.organizationId });
        return presentConfig(row);
    };

    /**
     * Connection test (spec §16): decrypt -> temporary transport -> verify()
     * -> sanitized result. Deliberately does NOT touch email_messages,
     * email_outbox, email_delivery_attempts, or the DLQ.
     */
    const testConnection = async ({ id, tenantId, organizationId }) => {
        const { row, config } = await decryptConfig({ id, tenantId, organizationId });
        const provider = providerRegistry.resolve(row.provider_code);
        if (!provider) throw AppError.unprocessable(`provider_code "${row.provider_code}" is not supported`);

        try {
            await Promise.race([
                provider.testConnection(config),
                new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("connection test timed out"), { code: "ETIMEDOUT" })), env.EMAIL_PROVIDER_TEST_TIMEOUT_MS)),
            ]);
            await repositories.providerConfigs.recordTestResultInScope(db, { id, tenantId, organizationId, status: "CONNECTED" });
            logger.info("provider_config.test_connection_succeeded", { providerConfigId: id, tenantId, organizationId });
            return { provider_id: id, status: "CONNECTED", tested_at: new Date().toISOString() };
        } catch (error) {
            const normalized = provider.normalizeError(error);
            const errorCode = normalized.code || (typeof normalized.smtpCode === "number" ? String(normalized.smtpCode) : normalized.type) || "UNKNOWN";
            await repositories.providerConfigs.recordTestResultInScope(db, { id, tenantId, organizationId, status: "FAILED", errorCode });
            logger.warn("provider_config.test_connection_failed", { providerConfigId: id, tenantId, organizationId, errorCode });
            // Sanitized: never the raw error message that could carry
            // hostnames-with-embedded-credentials or a transport stack.
            throw AppError.unprocessable("Provider connection test failed", [{ path: "config", message: `connection failed (${errorCode})` }]);
        }
    };

    const archive = async ({ id, tenantId, organizationId }) => {
        const row = await repositories.providerConfigs.archiveInScope(db, { id, tenantId, organizationId });
        if (!row) throw AppError.notFound("Provider config not found");
        if (transportCache) transportCache.invalidate(id);
        logger.info("provider_config.archived", { providerConfigId: id, tenantId, organizationId });
        return presentConfig(row);
    };

    /**
     * Phase 10 (spec §54-55): (re)issues the shared secret this provider
     * config's webhook adapter verifies inbound requests against.
     *
     * Workstream 4: `plaintext` is now optional. Two genuinely different
     * cases share this one method:
     *   - self-issued (omitted, the original Phase 10 behavior): WE generate
     *     the secret and the operator configures the provider's dashboard to
     *     sign with it -- fits a provider we fully control (e.g. the "test"
     *     adapter) or one that lets the caller supply its own signing secret.
     *   - externally-issued (provided): a real provider like Resend/SendGrid
     *     generates ITS OWN signing secret when a webhook endpoint is
     *     created on their side (Resend's is Svix-issued, "whsec_..."), and
     *     an operator pastes that value in here -- there is no way for us to
     *     invent a secret Resend would already be signing with.
     * Either way the plaintext is returned to the caller EXACTLY ONCE, at
     * issuance time -- same convention as an API key -- and is never
     * retrievable again afterward (only webhook_secret_fingerprint survives
     * for support/audit comparison, never the plaintext or the encrypted
     * envelope).
     */
    const setWebhookSecret = async ({ id, tenantId, organizationId, plaintext: providedPlaintext }) => {
        const existing = await repositories.providerConfigs.findByIdInScope(db, { id, tenantId, organizationId });
        if (!existing) throw AppError.notFound("Provider config not found");

        const plaintext = providedPlaintext || crypto.randomBytes(32).toString("hex");
        const webhookSecretEncrypted = credentialEncryption.encrypt(plaintext);
        const webhookSecretKeyId = keyring.activeKeyId;
        const webhookSecretFingerprint = fingerprintSecret(plaintext, secretFingerprintKey);

        const row = await repositories.providerConfigs.setWebhookSecretInScope(db, { id, tenantId, organizationId, webhookSecretEncrypted, webhookSecretFingerprint, webhookSecretKeyId });
        if (!row) throw AppError.notFound("Provider config not found");

        logger.info("provider_config.webhook_secret_issued", { providerConfigId: id, tenantId, organizationId, externallyIssued: Boolean(providedPlaintext) });
        return { ...presentConfig(row), webhook_secret: plaintext, webhook_secret_fingerprint: webhookSecretFingerprint };
    };

    return { create, getById, list, listCatalog, update, testConnection, archive, setWebhookSecret };
};

module.exports = { createProviderConfigService, presentConfig };
