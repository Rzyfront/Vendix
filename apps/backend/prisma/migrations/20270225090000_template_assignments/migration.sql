-- Template assignments shared by email and WhatsApp (QUI-1131/QUI-1132,
-- CONTRATO-PLANTILLAS-FLUJOS) + media header file of WhatsApp templates.
--
-- DATA IMPACT: none. Additive and idempotent: two new enums, one new empty
-- table and one nullable column on "crm_message_templates". No existing row
-- is updated, deleted or rewritten. Safe to run twice (the email PR may ship
-- the same table with the same definition).

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'template_assignment_scope_enum') THEN
    CREATE TYPE "template_assignment_scope_enum" AS ENUM ('product', 'order_event', 'campaign', 'workflow_node');
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'template_assignment_channel_enum') THEN
    CREATE TYPE "template_assignment_channel_enum" AS ENUM ('email', 'whatsapp');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "template_assignments" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "scope" "template_assignment_scope_enum" NOT NULL,
  "scope_ref" VARCHAR(120) NOT NULL,
  "channel" "template_assignment_channel_enum" NOT NULL,
  "template_id" INTEGER NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT now(),
  CONSTRAINT "template_assignments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "template_assignments_store_id_scope_scope_ref_channel_key"
  ON "template_assignments"("store_id", "scope", "scope_ref", "channel");

CREATE INDEX IF NOT EXISTS "template_assignments_store_id_channel_template_id_idx"
  ON "template_assignments"("store_id", "channel", "template_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'template_assignments_store_id_fkey') THEN
    ALTER TABLE "template_assignments"
      ADD CONSTRAINT "template_assignments_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

ALTER TABLE "crm_message_templates" ADD COLUMN IF NOT EXISTS "header_media" JSONB;
