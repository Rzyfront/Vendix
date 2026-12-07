-- QUI-1131 · Asignación de plantillas a flujos del negocio (producto, evento de
-- orden, campaña y nodo de workflow), genérica por canal (correo hoy, WhatsApp
-- con QUI-1132).
-- DATA IMPACT:
-- Tables affected: template_assignments (new table), no existing table changes
-- Expected row changes: none
-- Destructive operations: none
-- FK/cascade risk: template_assignments.store_id -> stores ON DELETE CASCADE
--   (child configuration rows only; stores are never deleted by this migration)
-- Idempotency: guarded CREATE TYPE, CREATE TABLE / INDEX IF NOT EXISTS,
--   guarded ADD CONSTRAINT

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'template_assignment_scope_enum') THEN
    CREATE TYPE "template_assignment_scope_enum" AS ENUM ('product', 'order_event', 'campaign', 'workflow_node');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'template_channel_enum') THEN
    CREATE TYPE "template_channel_enum" AS ENUM ('email', 'whatsapp');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "template_assignments" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "scope" "template_assignment_scope_enum" NOT NULL,
  "scope_ref" VARCHAR(100) NOT NULL,
  "channel" "template_channel_enum" NOT NULL,
  "template_id" INTEGER NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "template_assignments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "template_assignments_store_id_scope_scope_ref_channel_key"
  ON "template_assignments"("store_id", "scope", "scope_ref", "channel");
CREATE INDEX IF NOT EXISTS "template_assignments_store_id_channel_template_id_idx"
  ON "template_assignments"("store_id", "channel", "template_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'template_assignments_store_id_fkey') THEN
    ALTER TABLE "template_assignments"
      ADD CONSTRAINT "template_assignments_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;
END $$;
