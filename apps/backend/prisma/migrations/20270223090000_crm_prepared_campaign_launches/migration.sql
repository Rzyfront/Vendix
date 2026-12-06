-- QUI-1133 · Campañas prediseñadas: guardarlas sin destinatarios, lanzarlas
-- después (una o varias veces) a uno o varios segmentos.
--
-- DATA IMPACT:
-- Tables affected: crm_campaigns (schema only)
-- Expected row changes: none. Existing campaigns get is_prepared = false,
--   launched_from_id = NULL and segment_ids = '{}' (their segment stays in
--   segment_id), which is exactly how they behave today.
-- Destructive operations: none
-- FK/cascade risk: new self FK launched_from_id -> crm_campaigns(id) with
--   ON DELETE SET NULL; deleting a prepared campaign never deletes its launches.
-- Idempotency: IF NOT EXISTS / pg_constraint guard on every statement.

ALTER TABLE "crm_campaigns" ADD COLUMN IF NOT EXISTS "is_prepared" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "crm_campaigns" ADD COLUMN IF NOT EXISTS "launched_from_id" INTEGER;
ALTER TABLE "crm_campaigns" ADD COLUMN IF NOT EXISTS "segment_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_campaigns_launched_from_id_fkey'
  ) THEN
    ALTER TABLE "crm_campaigns"
      ADD CONSTRAINT "crm_campaigns_launched_from_id_fkey"
      FOREIGN KEY ("launched_from_id") REFERENCES "crm_campaigns"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "crm_campaigns_launched_from_id_idx" ON "crm_campaigns"("launched_from_id");
