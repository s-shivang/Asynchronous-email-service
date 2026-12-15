-- Workstream 3: encryption-key rotation.
--
-- Until now a single fixed SECRET_ENCRYPTION_KEY encrypted every row, so
-- rotating it required decrypting/re-encrypting everything atomically -- not
-- viable once real production provider credentials accumulate. This adds an
-- explicit `..._key_id` column next to each encrypted secret column so a
-- record's OWN key can be looked up at decrypt time (src/security/
-- credentialEncryption.js's v2 envelope already carries the same id inside
-- the ciphertext blob itself; the column exists so the rotation script and
-- ops queries ("how many rows still use the old key?") never need to parse
-- JSON to find out).
--
-- Every existing row predates this column and was encrypted under the
-- single legacy key -- backfilled to 'default', matching
-- encryptionKeyring.js's LEGACY_KEY_ID for a deployment that hasn't
-- configured a multi-key keyring yet.
ALTER TABLE email_provider_configs
    ADD COLUMN IF NOT EXISTS encryption_key_id VARCHAR(100) NOT NULL DEFAULT 'default',
    ADD COLUMN IF NOT EXISTS webhook_secret_key_id VARCHAR(100) NULL;

-- Backfill pre-existing rows explicitly (the column default only applies to
-- future inserts) -- makes "which key is this row on" always a real,
-- queryable fact rather than an implicit assumption for old rows.
UPDATE email_provider_configs SET encryption_key_id = 'default' WHERE encryption_key_id IS NULL;
UPDATE email_provider_configs SET webhook_secret_key_id = 'default' WHERE webhook_secret_encrypted IS NOT NULL AND webhook_secret_key_id IS NULL;

-- webhook_secret_key_id is intentionally nullable (mirrors
-- webhook_secret_encrypted itself being nullable -- not every provider
-- config has a webhook secret issued) but must never be set without a
-- webhook secret to go with it, and vice versa.
ALTER TABLE email_provider_configs
    ADD CONSTRAINT ck_email_provider_configs_webhook_secret_key_id_pairing
        CHECK ((webhook_secret_encrypted IS NULL) = (webhook_secret_key_id IS NULL));

-- Lets the rotation script (and any "how many rows are still on the old
-- key?" ops query) scan by key without a sequential scan.
CREATE INDEX IF NOT EXISTS ix_email_provider_configs_encryption_key_id ON email_provider_configs (encryption_key_id);
CREATE INDEX IF NOT EXISTS ix_email_provider_configs_webhook_secret_key_id ON email_provider_configs (webhook_secret_key_id) WHERE webhook_secret_key_id IS NOT NULL;
