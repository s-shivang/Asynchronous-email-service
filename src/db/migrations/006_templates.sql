-- 006_templates
-- Phase 7: canonical email-template backend -- template definitions, draft/
-- published versioning, layouts, and the exact-version lock on
-- email_messages that production sends must never silently re-resolve away
-- from (docs/phase-7-template-backend.md "Version freezing").
--
--   email_layouts            reusable outer shell (header/footer/logo/style
--                             tokens), PLATFORM/TENANT/ORGANIZATION scoped
--   email_templates           logical template (stable template_code),
--                             PLATFORM/TENANT/ORGANIZATION scoped, points at
--                             its current draft and/or published version
--   email_template_versions   one row per draft/published/superseded/
--                             archived version; PUBLISHED content is
--                             immutable (trigger-enforced below)
--
-- email_messages already has template_code/template_version_id (migration
-- 002, unvalidated FK-less columns because these tables did not exist yet).
-- This migration adds template_id and the FKs for both -- see
-- "exact-version lock" below.

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_layouts (
    id                BIGSERIAL PRIMARY KEY,
    scope_type        VARCHAR(20) NOT NULL CHECK (scope_type IN ('PLATFORM', 'TENANT', 'ORGANIZATION')),
    tenant_id         BIGINT NULL,
    organization_id   BIGINT NULL,
    user_id           BIGINT NULL,
    actor_type        VARCHAR(20) NOT NULL
                      CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),

    layout_code       VARCHAR(100) NOT NULL CHECK (layout_code ~ '^[a-z0-9]+(_[a-z0-9]+)*$'),
    name              VARCHAR(200) NOT NULL,
    -- { version, styles: {...tokens}, header: Block[], footer: Block[] } --
    -- same restricted block vocabulary as template bodies (src/templates/designerSchema.js).
    designer_schema   JSONB NOT NULL DEFAULT '{"version":1,"styles":{},"header":[],"footer":[]}'::jsonb,

    active            BOOLEAN NOT NULL DEFAULT true,
    archived_at       TIMESTAMPTZ NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- Never fake PLATFORM scope with tenant_id = 1: scope columns must be
    -- explicitly consistent with scope_type (spec §5).
    CONSTRAINT ck_email_layouts_scope CHECK (
        (scope_type = 'PLATFORM'     AND tenant_id IS NULL     AND organization_id IS NULL) OR
        (scope_type = 'TENANT'       AND tenant_id IS NOT NULL AND organization_id IS NULL) OR
        (scope_type = 'ORGANIZATION' AND tenant_id IS NOT NULL AND organization_id IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_email_layouts_scope_code
    ON email_layouts (scope_type, COALESCE(tenant_id, 0), COALESCE(organization_id, 0), layout_code)
    WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_email_layouts_scope
    ON email_layouts (tenant_id, organization_id) WHERE archived_at IS NULL;

DROP TRIGGER IF EXISTS trg_email_layouts_updated_at ON email_layouts;
CREATE TRIGGER trg_email_layouts_updated_at
    BEFORE UPDATE ON email_layouts
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_templates (
    id                        BIGSERIAL PRIMARY KEY,
    scope_type                VARCHAR(20) NOT NULL CHECK (scope_type IN ('PLATFORM', 'TENANT', 'ORGANIZATION')),
    tenant_id                 BIGINT NULL,
    organization_id           BIGINT NULL,

    template_code             VARCHAR(100) NOT NULL CHECK (template_code ~ '^[a-z0-9]+(_[a-z0-9]+)*$'),
    name                      VARCHAR(200) NOT NULL,
    description               TEXT NULL,
    category                  VARCHAR(50) NULL,
    event_code                VARCHAR(100) NULL,

    status                    VARCHAR(20) NOT NULL DEFAULT 'DRAFT'
                              CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')),
    active                    BOOLEAN NOT NULL DEFAULT true,

    -- Both nullable and independent: current_draft_version_id is the one
    -- active editable DRAFT (spec §55, "one active draft per template" for
    -- V1); published_version_id is the immutable version production sends
    -- resolve against. FKs added below, after email_template_versions exists.
    current_draft_version_id BIGINT NULL,
    published_version_id     BIGINT NULL,

    created_by_user_id        BIGINT NULL,
    updated_by_user_id        BIGINT NULL,
    actor_type                 VARCHAR(20) NOT NULL
                               CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),

    created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    archived_at                TIMESTAMPTZ NULL,

    CONSTRAINT ck_email_templates_scope CHECK (
        (scope_type = 'PLATFORM'     AND tenant_id IS NULL     AND organization_id IS NULL) OR
        (scope_type = 'TENANT'       AND tenant_id IS NOT NULL AND organization_id IS NULL) OR
        (scope_type = 'ORGANIZATION' AND tenant_id IS NOT NULL AND organization_id IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_email_templates_scope_code
    ON email_templates (scope_type, COALESCE(tenant_id, 0), COALESCE(organization_id, 0), template_code)
    WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_email_templates_scope_category
    ON email_templates (tenant_id, organization_id, category);
CREATE INDEX IF NOT EXISTS ix_email_templates_scope_updated
    ON email_templates (tenant_id, organization_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS ix_email_templates_event_code
    ON email_templates (event_code) WHERE event_code IS NOT NULL;

DROP TRIGGER IF EXISTS trg_email_templates_updated_at ON email_templates;
CREATE TRIGGER trg_email_templates_updated_at
    BEFORE UPDATE ON email_templates
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_template_versions (
    id                    BIGSERIAL PRIMARY KEY,
    template_id           BIGINT NOT NULL REFERENCES email_templates (id) ON DELETE RESTRICT,
    version_no            INTEGER NOT NULL CHECK (version_no >= 1),
    version_status        VARCHAR(20) NOT NULL DEFAULT 'DRAFT'
                          CHECK (version_status IN ('DRAFT', 'PUBLISHED', 'SUPERSEDED', 'ARCHIVED')),

    subject_template      TEXT NULL,
    preheader             TEXT NULL,
    -- Controlled block tree, spec §13: { version, blocks: [{id, type, props}] }.
    designer_schema       JSONB NOT NULL DEFAULT '{"version":1,"blocks":[]}'::jsonb,
    -- Filled only at publish time (templateRenderer's compile pass); NULL on
    -- every DRAFT. Immutable once set on a PUBLISHED row (trigger below).
    compiled_html         TEXT NULL,
    compiled_text         TEXT NULL,
    -- Simple JSON-Schema-like shape, spec §19: { type:"object", required:[],
    -- properties: { "path.to.var": { type, ... } } }.
    variable_schema       JSONB NOT NULL DEFAULT '{"type":"object","required":[],"properties":{}}'::jsonb,
    sample_data           JSONB NULL,
    layout_id             BIGINT NULL REFERENCES email_layouts (id) ON DELETE RESTRICT,
    checksum              CHAR(64) NULL,

    -- Audit trail for rollback/duplication (spec §36/§58): which version this
    -- one was derived from, if any. Never mutated once set.
    source_version_id     BIGINT NULL REFERENCES email_template_versions (id) ON DELETE RESTRICT,

    created_by_user_id    BIGINT NULL,
    actor_type            VARCHAR(20) NOT NULL
                          CHECK (actor_type IN ('USER', 'SERVICE', 'SYSTEM', 'SCHEDULED_JOB', 'WEBHOOK')),

    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at          TIMESTAMPTZ NULL,
    published_by_user_id  BIGINT NULL,
    archived_at           TIMESTAMPTZ NULL,

    UNIQUE (template_id, version_no)
);

CREATE INDEX IF NOT EXISTS ix_email_template_versions_template_status
    ON email_template_versions (template_id, version_status);

DROP TRIGGER IF EXISTS trg_email_template_versions_updated_at ON email_template_versions;
CREATE TRIGGER trg_email_template_versions_updated_at
    BEFORE UPDATE ON email_template_versions
    FOR EACH ROW EXECUTE FUNCTION email_set_updated_at();

-- Immutability (spec §9): once version_status = 'PUBLISHED', content columns
-- can never change. Status may still move PUBLISHED -> SUPERSEDED/ARCHIVED
-- (publish-a-newer-version / archive), and published_at/published_by_user_id
-- are write-once-then-frozen alongside the content -- only version_status,
-- archived_at, updated_at may still change on an already-PUBLISHED row.
CREATE OR REPLACE FUNCTION email_template_version_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF OLD.version_status = 'PUBLISHED' THEN
        IF NEW.subject_template   IS DISTINCT FROM OLD.subject_template
        OR NEW.preheader          IS DISTINCT FROM OLD.preheader
        OR NEW.designer_schema    IS DISTINCT FROM OLD.designer_schema
        OR NEW.compiled_html      IS DISTINCT FROM OLD.compiled_html
        OR NEW.compiled_text      IS DISTINCT FROM OLD.compiled_text
        OR NEW.variable_schema    IS DISTINCT FROM OLD.variable_schema
        OR NEW.sample_data        IS DISTINCT FROM OLD.sample_data
        OR NEW.layout_id          IS DISTINCT FROM OLD.layout_id
        OR NEW.checksum           IS DISTINCT FROM OLD.checksum
        OR NEW.published_at       IS DISTINCT FROM OLD.published_at
        OR NEW.published_by_user_id IS DISTINCT FROM OLD.published_by_user_id
        THEN
            RAISE EXCEPTION 'email_template_versions: content of a PUBLISHED version is immutable (id=%)', OLD.id
                USING ERRCODE = '23001'; -- restrict_violation
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_email_template_versions_immutable ON email_template_versions;
CREATE TRIGGER trg_email_template_versions_immutable
    BEFORE UPDATE ON email_template_versions
    FOR EACH ROW EXECUTE FUNCTION email_template_version_immutable();

-- ---------------------------------------------------------------------------
-- email_templates.current_draft_version_id / published_version_id -- added
-- after email_template_versions exists (avoids a create-time circular FK).
ALTER TABLE email_templates
    ADD CONSTRAINT fk_email_templates_current_draft_version
    FOREIGN KEY (current_draft_version_id) REFERENCES email_template_versions (id) ON DELETE RESTRICT;

ALTER TABLE email_templates
    ADD CONSTRAINT fk_email_templates_published_version
    FOREIGN KEY (published_version_id) REFERENCES email_template_versions (id) ON DELETE RESTRICT;

-- ---------------------------------------------------------------------------
-- Exact-version lock (spec §11/§42/§44): email_messages already carries
-- template_code/template_version_id (migration 002); this adds template_id
-- and validates both with real FKs. A TEMPLATE-mode email always stores the
-- exact template_id + template_version_id resolved at ACCEPTANCE time, and
-- the worker/executor render from that locked version_id only -- never
-- re-resolving template_code at execution time (see
-- docs/phase-7-template-backend.md "Version freezing").
ALTER TABLE email_messages
    ADD COLUMN IF NOT EXISTS template_id BIGINT NULL;

ALTER TABLE email_messages
    ADD CONSTRAINT fk_email_messages_template
    FOREIGN KEY (template_id) REFERENCES email_templates (id) ON DELETE RESTRICT;

ALTER TABLE email_messages
    ADD CONSTRAINT fk_email_messages_template_version
    FOREIGN KEY (template_version_id) REFERENCES email_template_versions (id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS ix_email_messages_template
    ON email_messages (template_id, template_version_id) WHERE template_id IS NOT NULL;
