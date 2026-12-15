-- 006_templates (down)
ALTER TABLE email_messages DROP CONSTRAINT IF EXISTS fk_email_messages_template_version;
ALTER TABLE email_messages DROP CONSTRAINT IF EXISTS fk_email_messages_template;
DROP INDEX IF EXISTS ix_email_messages_template;
ALTER TABLE email_messages DROP COLUMN IF EXISTS template_id;

ALTER TABLE email_templates DROP CONSTRAINT IF EXISTS fk_email_templates_published_version;
ALTER TABLE email_templates DROP CONSTRAINT IF EXISTS fk_email_templates_current_draft_version;

DROP TRIGGER IF EXISTS trg_email_template_versions_immutable ON email_template_versions;
DROP FUNCTION IF EXISTS email_template_version_immutable();

DROP TRIGGER IF EXISTS trg_email_template_versions_updated_at ON email_template_versions;
DROP TABLE IF EXISTS email_template_versions;

DROP TRIGGER IF EXISTS trg_email_templates_updated_at ON email_templates;
DROP TABLE IF EXISTS email_templates;

DROP TRIGGER IF EXISTS trg_email_layouts_updated_at ON email_layouts;
DROP TABLE IF EXISTS email_layouts;
