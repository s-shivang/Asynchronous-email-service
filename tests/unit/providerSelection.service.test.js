const test = require("node:test");
const assert = require("node:assert/strict");
const { createProviderSelectionService, ProviderSelectionError } = require("../../src/services/providerSelection.service");

const SCOPE = { tenantId: "1", organizationId: "2" };

const makeRepositories = (overrides = {}) => ({
    providerConfigs: {
        findByIdInScope: async () => null,
        findDefaultInScope: async () => null,
        listActiveByPriorityInScope: async () => [],
        ...overrides.providerConfigs,
    },
    senderIdentities: {
        findByIdInScope: async () => null,
        findDefaultForProviderInScope: async () => null,
        findOldestActiveForProviderInScope: async () => null,
        ...overrides.senderIdentities,
    },
});

test("explicit provider_config_id on the email wins when it resolves in scope and is active", async () => {
    const explicit = { id: "77", active: true };
    const repositories = makeRepositories({ providerConfigs: { findByIdInScope: async (db, { id }) => (id === "77" ? explicit : null) } });
    const service = createProviderSelectionService({ db: {}, repositories });
    const result = await service.resolveProviderConfig({ email: { provider_config_id: "77" }, ...SCOPE });
    assert.equal(result.id, "77");
});

test("an explicit provider_config_id that does not resolve in scope is a PERMANENT ProviderSelectionError, never silently ignored", async () => {
    const repositories = makeRepositories();
    const service = createProviderSelectionService({ db: {}, repositories });
    await assert.rejects(() => service.resolveProviderConfig({ email: { provider_config_id: "999" }, ...SCOPE }), ProviderSelectionError);
});

test("an explicit provider_config_id that is inactive is rejected, never silently falls back", async () => {
    const repositories = makeRepositories({ providerConfigs: { findByIdInScope: async () => ({ id: "1", active: false }) } });
    const service = createProviderSelectionService({ db: {}, repositories });
    await assert.rejects(() => service.resolveProviderConfig({ email: { provider_config_id: "1" }, ...SCOPE }), ProviderSelectionError);
});

test("no explicit id -> falls back to the tenant/org default config", async () => {
    const byDefault = { id: "5" };
    const repositories = makeRepositories({ providerConfigs: { findDefaultInScope: async () => byDefault } });
    const service = createProviderSelectionService({ db: {}, repositories });
    const result = await service.resolveProviderConfig({ email: {}, ...SCOPE });
    assert.equal(result.id, "5");
});

test("no explicit id, no default -> falls back to lowest-priority active config", async () => {
    const repositories = makeRepositories({ providerConfigs: { listActiveByPriorityInScope: async () => [{ id: "9" }, { id: "10" }] } });
    const service = createProviderSelectionService({ db: {}, repositories });
    const result = await service.resolveProviderConfig({ email: {}, ...SCOPE });
    assert.equal(result.id, "9");
});

test("nothing configured at all -> a clear PERMANENT configuration error, never a random/undefined selection", async () => {
    const repositories = makeRepositories();
    const service = createProviderSelectionService({ db: {}, repositories });
    await assert.rejects(() => service.resolveProviderConfig({ email: {}, ...SCOPE }), ProviderSelectionError);
});

test("selection is deterministic across repeated calls with the same inputs (never random)", async () => {
    const repositories = makeRepositories({ providerConfigs: { listActiveByPriorityInScope: async () => [{ id: "1" }, { id: "2" }, { id: "3" }] } });
    const service = createProviderSelectionService({ db: {}, repositories });
    const results = await Promise.all(Array.from({ length: 10 }, () => service.resolveProviderConfig({ email: {}, ...SCOPE })));
    assert.ok(results.every((r) => r.id === "1"));
});

// ---------------------------------------------------------------------------
// Sender identity selection
// ---------------------------------------------------------------------------

test("explicit sender_identity_id must belong to the resolved provider config, never a spoofed cross-provider sender", async () => {
    const providerConfig = { id: "1" };
    const repositories = makeRepositories({ senderIdentities: { findByIdInScope: async () => ({ id: "50", provider_config_id: "OTHER_PROVIDER", active: true }) } });
    const service = createProviderSelectionService({ db: {}, repositories });
    await assert.rejects(() => service.resolveSenderIdentity({ email: { sender_identity_id: "50" }, ...SCOPE, providerConfig }), (error) => {
        assert.ok(error instanceof ProviderSelectionError);
        assert.equal(error.type, "SENDER_NOT_ALLOWED");
        return true;
    });
});

test("explicit sender_identity_id that does not exist in scope is rejected", async () => {
    const repositories = makeRepositories();
    const service = createProviderSelectionService({ db: {}, repositories });
    await assert.rejects(() => service.resolveSenderIdentity({ email: { sender_identity_id: "1" }, ...SCOPE, providerConfig: { id: "1" } }), ProviderSelectionError);
});

test("no explicit sender -> default sender for the resolved provider", async () => {
    const providerConfig = { id: "1" };
    const repositories = makeRepositories({ senderIdentities: { findDefaultForProviderInScope: async () => ({ id: "3", provider_config_id: "1" }) } });
    const service = createProviderSelectionService({ db: {}, repositories });
    const result = await service.resolveSenderIdentity({ email: {}, ...SCOPE, providerConfig });
    assert.equal(result.id, "3");
});

test("no explicit sender, no default -> deterministic oldest-active fallback", async () => {
    const providerConfig = { id: "1" };
    const repositories = makeRepositories({ senderIdentities: { findOldestActiveForProviderInScope: async () => ({ id: "9", provider_config_id: "1" }) } });
    const service = createProviderSelectionService({ db: {}, repositories });
    const result = await service.resolveSenderIdentity({ email: {}, ...SCOPE, providerConfig });
    assert.equal(result.id, "9");
});

test("no sender at all for the resolved provider -> PERMANENT configuration failure", async () => {
    const repositories = makeRepositories();
    const service = createProviderSelectionService({ db: {}, repositories });
    await assert.rejects(() => service.resolveSenderIdentity({ email: {}, ...SCOPE, providerConfig: { id: "1" } }), ProviderSelectionError);
});

test("resolve() composes provider then sender resolution", async () => {
    const repositories = makeRepositories({
        providerConfigs: { findDefaultInScope: async () => ({ id: "1" }) },
        senderIdentities: { findDefaultForProviderInScope: async () => ({ id: "2", provider_config_id: "1" }) },
    });
    const service = createProviderSelectionService({ db: {}, repositories });
    const result = await service.resolve({ email: {}, ...SCOPE });
    assert.equal(result.providerConfig.id, "1");
    assert.equal(result.senderIdentity.id, "2");
});
