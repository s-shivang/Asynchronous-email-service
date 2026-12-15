// Request contracts for /internal/providers. Scope (tenant/org/user) is
// NEVER read from the body -- only req.internalContext. `config` is passed
// through loosely here (an object of unknown shape) and fully validated
// against the SPECIFIC provider's own schema inside providerConfig.service.js
// (dispatched by provider_code through providerConfigKit.registry.js -- SMTP's
// host/port/username/password, Resend's apiKey, or any future provider's own
// shape), so field errors are reported against the actual per-provider
// schema, not duplicated (and inevitably drifted) here.
const { z } = require("zod");

const PROVIDER_CODE_RE = /^[a-z0-9-]{1,20}$/;

const providerConfigInput = z.object({}).passthrough();

// Phase 13 (general per-tenant rate limiting, Layer B): opt-in per-provider
// send throttling. NULL/omitted means "no limit" -- see migration 010.
const maxConcurrencyInput = z.number().int().min(1).max(1000);
const maxPerMinuteInput = z.number().int().min(1).max(100000);

const createProviderConfigSchema = z
    .object({
        provider_code: z.string().trim().toLowerCase().regex(PROVIDER_CODE_RE, "must be lowercase letters, digits and hyphens"),
        display_name: z.string().trim().min(1).max(100),
        config: providerConfigInput,
        priority: z.number().int().min(0).max(100000).optional().default(100),
        active: z.boolean().optional().default(true),
        is_default: z.boolean().optional().default(false),
        max_concurrency: maxConcurrencyInput.optional(),
        max_per_minute: maxPerMinuteInput.optional(),
    })
    .strict();

const updateProviderConfigSchema = z
    .object({
        display_name: z.string().trim().min(1).max(100).optional(),
        config: providerConfigInput.optional(),
        priority: z.number().int().min(0).max(100000).optional(),
        active: z.boolean().optional(),
        is_default: z.boolean().optional(),
        max_concurrency: maxConcurrencyInput.optional(),
        max_per_minute: maxPerMinuteInput.optional(),
    })
    .strict()
    .refine((value) => Object.keys(value).length > 0, { message: "at least one field must be provided" });

// Workstream 4: optional body for POST /:id/webhook-secret. Omitted (or an
// empty body) keeps the original self-issued behavior (server generates a
// random secret); provided means an operator is pasting in a secret a real
// provider (Resend/SendGrid) issued on its own side.
const setWebhookSecretSchema = z
    .object({
        webhook_secret: z.string().trim().min(16, "must be at least 16 characters").max(500).optional(),
    })
    .strict();

module.exports = { createProviderConfigSchema, updateProviderConfigSchema, setWebhookSecretSchema };
