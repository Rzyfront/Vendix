-- QUI-1131 · Plantillas de correo: biblioteca de plantillas reutilizables y fuente del diseñador visual.
-- DATA IMPACT:
-- Tables affected: email_templates (schema only)
-- Expected row changes: none (existing rows take kind = 'event' via the column default)
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD COLUMN / CREATE INDEX IF NOT EXISTS

ALTER TABLE "email_templates" ADD COLUMN IF NOT EXISTS "kind" VARCHAR(20) NOT NULL DEFAULT 'event';
ALTER TABLE "email_templates" ADD COLUMN IF NOT EXISTS "name" VARCHAR(150);
-- Visual designer source (GrapesJS project data with the MJML tree). NULL for
-- templates written as plain HTML; the sent email always uses body_html.
ALTER TABLE "email_templates" ADD COLUMN IF NOT EXISTS "design_json" JSONB;

CREATE INDEX IF NOT EXISTS "email_templates_store_id_kind_idx" ON "email_templates"("store_id", "kind");
