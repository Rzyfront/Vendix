-- WhatsApp templates lifecycle (QUI-1132, odd/tasks/whatsapp-templates.md, T1).
--
-- DATA IMPACT: none. Additive and idempotent on "crm_message_templates": new
-- nullable columns, two columns with a constant default (existing rows get
-- '[]' / now()) and one index. No row is updated, deleted or rewritten
-- beyond the column defaults.

ALTER TABLE "crm_message_templates" ADD COLUMN IF NOT EXISTS "meta_template_id" VARCHAR(64);
ALTER TABLE "crm_message_templates" ADD COLUMN IF NOT EXISTS "rejection_reason" TEXT;
ALTER TABLE "crm_message_templates" ADD COLUMN IF NOT EXISTS "variable_bindings" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "crm_message_templates" ADD COLUMN IF NOT EXISTS "submitted_at" TIMESTAMP(6);
ALTER TABLE "crm_message_templates" ADD COLUMN IF NOT EXISTS "created_at" TIMESTAMP(6) NOT NULL DEFAULT now();
ALTER TABLE "crm_message_templates" ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMP(6) NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS "crm_message_templates_store_id_status_idx"
  ON "crm_message_templates"("store_id", "status");
