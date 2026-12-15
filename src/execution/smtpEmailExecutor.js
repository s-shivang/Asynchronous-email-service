// Real EmailExecutor implementation (satisfies emailExecutor.interface.js),
// replacing Phase 3's "no provider" feature-disabled path. Resolves the
// provider + sender for THIS message's tenant/organization, decrypts
// credentials, invokes the resolved provider adapter (SMTP, or -- as of
// Workstream 4 -- Resend, or any future provider registered in
// provider.registry.js), and returns a classified outcome -- it never
// performs a PostgreSQL state transition itself; the worker/
// deliveryAttempt.service.js own that (see docs/phase-4-smtp-provider.md
// "Execution boundary"). Despite the filename (kept for history/git-blame
// continuity from Phase 4, when SMTP was the only provider), nothing in
// this file is SMTP-specific: provider resolution and config
// validation/decryption both dispatch through provider_code-keyed
// registries (provider.registry.js, providerConfigKit.registry.js), never a
// hardcoded provider check.
const { createRepositories } = require("../repositories");
const { classify } = require("../retry/retryClassifier");
const { createProviderSelectionService, ProviderSelectionError } = require("../services/providerSelection.service");
const { createProviderThrottleService } = require("../services/providerThrottle.service");
const { createCredentialEncryption } = require("../security/credentialEncryption");
const { loadEncryptionKeyring } = require("../security/encryptionKeyring");
const { createDocumentStorage } = require("../storage");
const { resolveConfigKit } = require("../providers/providerConfigKit.registry");
const { ProviderError } = require("../providers/provider.errors");
const { renderTemplate, TemplateRenderError } = require("../templates/templateRenderer");

const PROVIDER_LABEL_BY_CODE = Object.freeze({ smtp: "SMTP", resend: "RESEND" });
const providerLabelFor = (providerCode) => PROVIDER_LABEL_BY_CODE[providerCode] || providerCode.toUpperCase();

/**
 * @param {{ env: object, logger: object, db: object, repositories?: object,
 *           providerRegistry: object, providerSelectionService?: object, providerThrottleService?: object }} deps
 */
const createSmtpEmailExecutor = ({
    env,
    logger,
    db,
    repositories = createRepositories(),
    providerRegistry,
    providerSelectionService = createProviderSelectionService({ db, repositories }),
    providerThrottleService = createProviderThrottleService({ env, logger }),
    documentStorage = createDocumentStorage({ env, logger }),
}) => {
    const credentialEncryption = createCredentialEncryption(loadEncryptionKeyring(env));
    const rawSendCallers = new Set(env.EMAIL_RAW_SEND_CALLERS);

    /**
     * @param {{ email: object, recipients: object[], attempt: { attemptNo: number, emailId: string, tenantId: string, organizationId: string } }} context
     */
    const execute = async ({ email, recipients, attempt }) => {
        const { tenantId, organizationId } = attempt;

        // Phase 7: render TEMPLATE-mode emails from the EXACT version locked
        // at acceptance time (spec §41/§42/§44) -- never re-resolve
        // template_code here. The rendered snapshot is persisted before the
        // provider call so a historical email can always be reconstructed
        // without depending on the (mutable) live template state (spec §12).
        let renderedSubject = email.subject;
        let renderedHtml = email.rendered_html;
        let renderedText = email.rendered_text;

        if (email.content_mode === "TEMPLATE") {
            if (!email.template_version_id) {
                return { outcome: "PERMANENT_FAILURE", error: { type: "INVALID_TEMPLATE", message: "TEMPLATE email has no locked template_version_id" } };
            }
            const version = await repositories.templateVersions.findById(db, { id: email.template_version_id });
            if (!version) {
                return { outcome: "PERMANENT_FAILURE", error: { type: "INVALID_TEMPLATE", message: "the locked template version no longer exists" } };
            }
            const layout = version.layout_id ? await repositories.layouts.findByIdInScope(db, { id: version.layout_id, tenantId, organizationId, includePlatform: true }) : null;
            let rendered;
            try {
                rendered = renderTemplate({
                    version: { subject_template: version.subject_template || "", designer_schema: version.designer_schema, variable_schema: version.variable_schema },
                    layout: layout ? { designer_schema: layout.designer_schema } : null,
                    data: email.template_data || {},
                    mode: "send",
                    maxHtmlBytes: env.EMAIL_RENDER_MAX_HTML_BYTES,
                });
            } catch (error) {
                if (error instanceof TemplateRenderError) {
                    return { outcome: "PERMANENT_FAILURE", error: { type: "INVALID_TEMPLATE_DATA", message: error.message } };
                }
                throw error;
            }
            renderedSubject = rendered.subject;
            renderedHtml = rendered.html;
            renderedText = rendered.text;

            const persisted = await repositories.emails.setRenderedContentInScope(db, { id: email.id, tenantId, organizationId, subject: renderedSubject, renderedHtml, renderedText });
            if (!persisted) {
                // Lost the PROCESSING episode (e.g. reconciliation raced this
                // attempt) between claim and render -- never send unpersisted content.
                return { outcome: "AMBIGUOUS", error: { message: "could not persist the rendered template snapshot before the provider call" } };
            }
        } else if (email.content_mode !== "RAW") {
            return { outcome: "PERMANENT_FAILURE", error: { type: "INVALID_TEMPLATE", message: `unrecognized content_mode "${email.content_mode}"` } };
        }

        // Revalidate raw-send authorization at execution time, not just at
        // acceptance time (spec §25): EMAIL_RAW_SEND_CALLERS may have
        // changed between when this email was queued and now. TEMPLATE-mode
        // emails are not subject to this gate -- it exists specifically to
        // restrict who may send unvalidated subject/HTML, which a rendered
        // template is not (Phase 7).
        if (email.content_mode === "RAW" && !rawSendCallers.has(email.caller)) {
            return {
                outcome: "PERMANENT_FAILURE",
                error: { type: "UNAUTHORIZED_RAW_SEND", message: `caller "${email.caller}" is no longer authorized for RAW sends` },
            };
        }

        let providerConfig;
        let senderIdentity;
        try {
            ({ providerConfig, senderIdentity } = await providerSelectionService.resolve({ email, tenantId, organizationId }));
        } catch (error) {
            if (error instanceof ProviderSelectionError) {
                return { outcome: "PERMANENT_FAILURE", error: { type: error.type, message: error.message } };
            }
            throw error;
        }

        const provider = providerRegistry.resolve(providerConfig.provider_code);
        if (!provider) {
            return {
                outcome: "PERMANENT_FAILURE",
                error: { type: "INVALID_PROVIDER_CONFIG", message: `provider_code "${providerConfig.provider_code}" is not registered in this deployment` },
                providerConfigId: providerConfig.id,
            };
        }
        const providerLabel = providerLabelFor(providerConfig.provider_code);

        // Phase 13 (general per-tenant rate limiting, Layer B): limits how
        // fast THIS provider config may actually be invoked, independent of
        // how many tenants share it or how fast Layer A admits their sends.
        // Checked before any DB write below (config fetch, submission
        // marker) so a throttled attempt is as cheap as possible and --
        // critically -- BEFORE the submission marker, so it classifies as
        // an ordinary "no marker set yet" retryable failure, identical to
        // any other transient pre-call failure (see reconciliation.service.js
        // Case A). It is never a fabricated network/SMTP error type.
        const throttle = await providerThrottleService.acquire({ providerConfigId: providerConfig.id, maxConcurrency: providerConfig.max_concurrency, maxPerMinute: providerConfig.max_per_minute });
        if (!throttle.allowed) {
            logger.warn("smtp_executor.provider_throttled", { providerConfigId: providerConfig.id, retryAfterMs: throttle.retryAfterMs });
            return {
                outcome: "RETRYABLE_FAILURE",
                error: { type: "PROVIDER_THROTTLED", message: "provider send rate/concurrency limit reached; will retry" },
                provider: providerLabel,
                providerConfigId: providerConfig.id,
            };
        }

        try {
            const configWithSecret = await repositories.providerConfigs.findByIdInScopeWithSecret(db, { id: providerConfig.id, tenantId, organizationId });
            if (!configWithSecret) {
                return { outcome: "PERMANENT_FAILURE", error: { type: "INVALID_PROVIDER_CONFIG", message: "provider config disappeared between selection and execution" }, providerConfigId: providerConfig.id };
            }

            let decryptedConfig;
            try {
                const configKit = resolveConfigKit(providerConfig.provider_code);
                if (!configKit) throw new Error(`provider_code "${providerConfig.provider_code}" has no config kit registered`);
                const plaintext = credentialEncryption.decrypt(configWithSecret.encrypted_config);
                const validated = configKit.validate(JSON.parse(plaintext));
                if (!validated.ok) throw new Error(`stored provider config failed validation: ${validated.errors.join("; ")}`);
                decryptedConfig = validated.value;
            } catch (error) {
                // Never log the plaintext/ciphertext; the decrypt/validate
                // failure reason itself is safe (no secret material in it).
                logger.error("smtp_executor.config_unusable", { providerConfigId: providerConfig.id, error: { message: error.message } });
                return {
                    outcome: "PERMANENT_FAILURE",
                    error: { type: "INVALID_PROVIDER_CONFIG", message: "stored provider credentials could not be decrypted or are invalid" },
                    provider: providerLabel,
                    providerConfigId: providerConfig.id,
                };
            }

            // Durable provider-invocation marker, its OWN statement, set
            // immediately before the network call (spec §46/§47 -- see
            // reconciliation.service.js for how this disambiguates a
            // pre-provider-call crash from a during/after-call crash).
            const marked = await repositories.emails.markSubmissionStartedInScope(db, { id: email.id, tenantId, organizationId });
            if (!marked) {
                return {
                    outcome: "AMBIGUOUS",
                    error: { message: "could not record the submission marker before the provider call; the message may no longer be safely claimable" },
                    provider: providerLabel,
                    providerConfigId: providerConfig.id,
                };
            }

            // Phase 14 (attachments): loaded from the immutable snapshot
            // rows written at acceptance time -- never re-resolved against
            // the storage service's CURRENT state (spec: "the referenced
            // attachment must remain readable", but WHAT it was is fixed at
            // acceptance). Content itself is fetched lazily, once, only if
            // the provider adapter actually needs bytes -- never buffered
            // here, never persisted in PostgreSQL.
            const attachmentRows = await repositories.attachments.listByEmailInScope(db, { emailId: email.id, tenantId, organizationId });
            const attachments = attachmentRows.map((row) => ({
                filename: row.original_filename,
                contentType: row.content_type,
                sizeBytes: row.size_bytes,
                disposition: row.disposition,
                contentId: row.content_id,
                getStream: () => documentStorage.fetchContent({ storageObjectId: row.storage_object_id, tenantId, organizationId }),
            }));

            const messageContext = {
                config: decryptedConfig,
                providerConfigId: providerConfig.id,
                secretFingerprint: providerConfig.secret_fingerprint,
                from: { email: senderIdentity.email_address, displayName: senderIdentity.display_name },
                replyTo: email.reply_to || undefined,
                subject: renderedSubject,
                html: renderedHtml || null,
                text: renderedText || null,
                recipients: recipients.map((recipient) => ({ email: recipient.email_address, type: recipient.recipient_type })),
                emailId: email.id,
                attachments,
            };

            try {
                const result = await provider.send(messageContext);
                return {
                    outcome: "SUCCESS",
                    providerMessageId: result.providerMessageId || null,
                    providerResponseReference: JSON.stringify(result.safeMetadata || {}),
                    provider: providerLabel,
                    providerConfigId: providerConfig.id,
                    recipientOutcome: { accepted: result.acceptedRecipients || [], rejected: result.rejectedRecipients || [] },
                };
            } catch (rawError) {
                const providerError = rawError instanceof ProviderError ? rawError : provider.normalizeError(rawError);
                const normalized = providerError.toNormalizedError ? providerError.toNormalizedError() : { message: providerError.message };
                const classification = classify(normalized);
                const base = { error: normalized, provider: providerLabel, providerConfigId: providerConfig.id };

                if (classification.errorClass === "AMBIGUOUS") return { outcome: "AMBIGUOUS", ...base };
                if (classification.errorClass === "RETRYABLE") return { outcome: "RETRYABLE_FAILURE", ...base };
                // PERMANENT and POLICY both surface as PERMANENT_FAILURE here --
                // deliveryAttempt.service.js's permanentFailure() re-derives the
                // finer POLICY/PERMANENT error_class from error.type.
                return { outcome: "PERMANENT_FAILURE", ...base };
            }
        } finally {
            await throttle.release();
        }
    };

    return { execute };
};

module.exports = { createSmtpEmailExecutor };
