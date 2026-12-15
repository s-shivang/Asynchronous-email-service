// Administrative encryption-key rotation job (Workstream 3).
//
//   node src/security/rotateEncryptionKeys.js status
//     Reports how many email_provider_configs rows are on each key, for
//     both encrypted columns -- the "verify zero records use old key"
//     check in the rotation lifecycle:
//       add new key -> mark active -> new writes use it -> re-encrypt old
//       records gradually -> verify zero records use old key -> retire old key
//
//   node src/security/rotateEncryptionKeys.js rotate --target=provider-config|webhook-secret|all --old-key-id=<id> [--dry-run] [--batch-size=100] [--max-batches=50]
//     For every row still on --old-key-id: decrypt with the key its own
//     envelope names, re-encrypt with the keyring's current active key, and
//     transactionally update ciphertext + key id (+ fingerprint, since it is
//     cheap to refresh as a side effect of re-encrypting anyway).
//
// Design constraints (all deliberate, per the rotation spec):
//   - resumable / safe to interrupt: each row is one independent, guarded
//     UPDATE (see providerConfig.repository.js#rotateEncryptionKeyInScope);
//     killing this process mid-run leaves already-rotated rows rotated and
//     the rest untouched, ready to pick up again on the next invocation.
//   - idempotent: the UPDATE's WHERE clause re-checks the row is STILL on
//     old-key-id at write time. A row already rotated (by a previous run,
//     or a concurrent one) simply matches zero rows and is skipped, never
//     double-encrypted or corrupted.
//   - bounded batches: never one giant scan/update; --batch-size caps each
//     page, --max-batches caps this invocation's total work so a very large
//     table is rotated over several bounded runs rather than one long one.
//   - dry-run: does everything up to (but never including) the persisting
//     UPDATE -- decrypts, re-encrypts in memory, reports what WOULD change.
//   - auditable: structured log line per row (ids + old/new key id only)
//     and a final summary object; the plaintext secret is never logged, and
//     the ciphertext itself is never logged either.
const { loadEnv } = require("../config/env");
const { loadEncryptionKeyring } = require("./encryptionKeyring");
const { createCredentialEncryption } = require("./credentialEncryption");
const { fingerprintSecret } = require("../providers/smtp/smtp.config");
const { validateSmtpConfig } = require("../providers/smtp/smtp.config");
const { createRepositories } = require("../repositories");

const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_MAX_BATCHES = 1000;

/**
 * @param {{ db: object, repositories: object, credentialEncryption: object, activeKeyBytes: Buffer, oldKeyId: string, batchSize: number, maxBatches: number, dryRun: boolean, logger?: object }} options
 */
const rotateProviderConfigCredentials = async ({ db, repositories, credentialEncryption, activeKeyBytes, oldKeyId, batchSize, maxBatches, dryRun, logger = console }) => {
    const activeKeyId = credentialEncryption.activeKeyId;
    let afterId = 0;
    let batches = 0;
    let scanned = 0;
    let rotated = 0;
    let skippedAlreadyRotated = 0;
    let failed = 0;

    while (batches < maxBatches) {
        const rows = await repositories.providerConfigs.listByEncryptionKeyId(db, { keyId: oldKeyId, limit: batchSize, afterId });
        if (rows.length === 0) break;
        batches += 1;

        for (const row of rows) {
            scanned += 1;
            afterId = row.id;
            try {
                const plaintext = credentialEncryption.decrypt(row.encrypted_config);
                const validated = validateSmtpConfig(JSON.parse(plaintext));
                if (!validated.ok) throw new Error("stored provider config failed validation");
                const newEncryptedConfig = credentialEncryption.encrypt(plaintext);
                const newSecretFingerprint = fingerprintSecret(validated.value.password, activeKeyBytes);

                if (dryRun) {
                    logger.info("rotate_encryption_keys.would_rotate", { target: "provider-config", id: row.id, fromKeyId: oldKeyId, toKeyId: activeKeyId });
                    continue;
                }

                const applied = await repositories.providerConfigs.rotateEncryptionKeyInScope(db, {
                    id: row.id,
                    expectedCurrentKeyId: oldKeyId,
                    newEncryptedConfig,
                    newKeyId: activeKeyId,
                    newSecretFingerprint,
                });
                if (applied) {
                    rotated += 1;
                    logger.info("rotate_encryption_keys.rotated", { target: "provider-config", id: row.id, fromKeyId: oldKeyId, toKeyId: activeKeyId });
                } else {
                    skippedAlreadyRotated += 1;
                    logger.info("rotate_encryption_keys.skipped_already_rotated", { target: "provider-config", id: row.id, expectedFromKeyId: oldKeyId });
                }
            } catch (error) {
                failed += 1;
                // Never the plaintext/ciphertext; the failure reason itself
                // carries no secret material.
                logger.error("rotate_encryption_keys.failed", { target: "provider-config", id: row.id, error: error.message });
            }
        }
    }

    return { target: "provider-config", dryRun, oldKeyId, activeKeyId, batches, scanned, rotated, skippedAlreadyRotated, failed };
};

const rotateWebhookSecrets = async ({ db, repositories, credentialEncryption, activeKeyBytes, oldKeyId, batchSize, maxBatches, dryRun, logger = console }) => {
    const activeKeyId = credentialEncryption.activeKeyId;
    let afterId = 0;
    let batches = 0;
    let scanned = 0;
    let rotated = 0;
    let skippedAlreadyRotated = 0;
    let failed = 0;

    while (batches < maxBatches) {
        const rows = await repositories.providerConfigs.listByWebhookSecretKeyId(db, { keyId: oldKeyId, limit: batchSize, afterId });
        if (rows.length === 0) break;
        batches += 1;

        for (const row of rows) {
            scanned += 1;
            afterId = row.id;
            try {
                const plaintext = credentialEncryption.decrypt(row.webhook_secret_encrypted);
                const newWebhookSecretEncrypted = credentialEncryption.encrypt(plaintext);
                const newWebhookSecretFingerprint = fingerprintSecret(plaintext, activeKeyBytes);

                if (dryRun) {
                    logger.info("rotate_encryption_keys.would_rotate", { target: "webhook-secret", id: row.id, fromKeyId: oldKeyId, toKeyId: activeKeyId });
                    continue;
                }

                const applied = await repositories.providerConfigs.rotateWebhookSecretKeyInScope(db, {
                    id: row.id,
                    expectedCurrentKeyId: oldKeyId,
                    newWebhookSecretEncrypted,
                    newKeyId: activeKeyId,
                    newWebhookSecretFingerprint,
                });
                if (applied) {
                    rotated += 1;
                    logger.info("rotate_encryption_keys.rotated", { target: "webhook-secret", id: row.id, fromKeyId: oldKeyId, toKeyId: activeKeyId });
                } else {
                    skippedAlreadyRotated += 1;
                    logger.info("rotate_encryption_keys.skipped_already_rotated", { target: "webhook-secret", id: row.id, expectedFromKeyId: oldKeyId });
                }
            } catch (error) {
                failed += 1;
                logger.error("rotate_encryption_keys.failed", { target: "webhook-secret", id: row.id, error: error.message });
            }
        }
    }

    return { target: "webhook-secret", dryRun, oldKeyId, activeKeyId, batches, scanned, rotated, skippedAlreadyRotated, failed };
};

/**
 * @param {{ db: object, repositories?: object, env: object, target: "provider-config"|"webhook-secret"|"all", oldKeyId: string, batchSize?: number, maxBatches?: number, dryRun?: boolean, logger?: object }} options
 */
const rotate = async ({ db, repositories = createRepositories(), env, target, oldKeyId, batchSize = DEFAULT_BATCH_SIZE, maxBatches = DEFAULT_MAX_BATCHES, dryRun = false, logger = console }) => {
    if (!oldKeyId) throw new Error("--old-key-id is required (which key's rows should be rotated)");
    const keyring = loadEncryptionKeyring(env);
    if (!keyring.keys.has(oldKeyId)) {
        throw new Error(`old key id "${oldKeyId}" is not present in the configured keyring -- it must still be loaded to decrypt existing rows`);
    }
    if (oldKeyId === keyring.activeKeyId) {
        throw new Error(`old key id "${oldKeyId}" is the currently ACTIVE key -- nothing to rotate away from it`);
    }
    const credentialEncryption = createCredentialEncryption(keyring);
    const activeKeyBytes = keyring.keys.get(keyring.activeKeyId);

    const results = [];
    if (target === "provider-config" || target === "all") {
        results.push(await rotateProviderConfigCredentials({ db, repositories, credentialEncryption, activeKeyBytes, oldKeyId, batchSize, maxBatches, dryRun, logger }));
    }
    if (target === "webhook-secret" || target === "all") {
        results.push(await rotateWebhookSecrets({ db, repositories, credentialEncryption, activeKeyBytes, oldKeyId, batchSize, maxBatches, dryRun, logger }));
    }
    return { results };
};

/** "verify zero records use old key" -- one status report per encrypted column. */
const status = async ({ db, repositories = createRepositories() }) => {
    const [encryptionKeyCounts, webhookSecretKeyCounts] = await Promise.all([
        repositories.providerConfigs.countByEncryptionKeyId(db),
        repositories.providerConfigs.countByWebhookSecretKeyId(db),
    ]);
    return {
        encrypted_config: encryptionKeyCounts.map((row) => ({ keyId: row.key_id, count: row.count })),
        webhook_secret_encrypted: webhookSecretKeyCounts.map((row) => ({ keyId: row.key_id, count: row.count })),
    };
};

const parseArgs = (argv) => {
    const flags = {};
    for (const arg of argv) {
        const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
        if (!match) continue;
        flags[match[1]] = match[2] === undefined ? true : match[2];
    }
    return flags;
};

const runCli = async (argv) => {
    const { Client } = require("pg");
    const { describeUrl } = require("../logging/redaction");

    const command = argv[0];
    const flags = parseArgs(argv.slice(1));
    const env = loadEnv();
    const client = new Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: env.DATABASE_CONNECT_TIMEOUT_MS });
    console.log(`Database: ${describeUrl(env.DATABASE_URL)}`);
    await client.connect();
    try {
        if (command === "status") {
            const report = await status({ db: client });
            console.log(JSON.stringify(report, null, 2));
            return report;
        }
        if (command === "rotate") {
            const target = flags.target || "all";
            if (!["provider-config", "webhook-secret", "all"].includes(target)) {
                throw new Error(`--target must be one of: provider-config, webhook-secret, all`);
            }
            const report = await rotate({
                db: client,
                env,
                target,
                oldKeyId: flags["old-key-id"],
                batchSize: flags["batch-size"] ? Number(flags["batch-size"]) : undefined,
                maxBatches: flags["max-batches"] ? Number(flags["max-batches"]) : undefined,
                dryRun: Boolean(flags["dry-run"]),
            });
            console.log(JSON.stringify(report, null, 2));
            return report;
        }
        throw new Error(`Unknown command "${command}". Use: status | rotate`);
    } finally {
        await client.end();
    }
};

if (require.main === module) {
    runCli(process.argv.slice(2)).catch((error) => {
        console.error(`rotate-encryption-keys failed: ${error.message}`);
        process.exit(1);
    });
}

module.exports = { rotate, status, rotateProviderConfigCredentials, rotateWebhookSecrets, parseArgs };
