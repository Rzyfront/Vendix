-- =====================================================================
-- F8 · M1 — Resoluciones por establecimiento (schema only).
--
-- ⚠️ MIGRATION ALERT: new table + FKs. No row of any existing table changes.
--
-- DATA IMPACT:
--   Tables affected: invoice_resolution_establishments (NEW, empty)
--   Tables preserved: invoice_resolutions, stores, invoices (no UPDATE, no DELETE)
--   Expected row changes: none
--   Destructive operations: none
--   FK/cascade risk: both FKs are ON DELETE RESTRICT (no cascade). Deleting a
--     store or a resolution with a live assignment fails instead of silently
--     dropping the assignment (the app maps it to STORE_HAS_ASSIGNED_RESOLUTION).
--   Idempotency: IF NOT EXISTS / pg_constraint guards.
--
-- Rationale (F8, Rafael Q11): in fiscal_scope ORGANIZATION each store emits
-- only with a resolution explicitly assigned to it; there is no fallback to a
-- shared numbering. One resolution may be assigned to several stores (F8-P1 =
-- A), hence a join table instead of a single column.
-- =====================================================================

CREATE TABLE IF NOT EXISTS "invoice_resolution_establishments" (
  "id" SERIAL NOT NULL,
  "invoice_resolution_id" INTEGER NOT NULL,
  "store_id" INTEGER NOT NULL,
  "source" VARCHAR(20) NOT NULL DEFAULT 'manual',
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "invoice_resolution_establishments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "invoice_resolution_establishments_resolution_store_key"
  ON "invoice_resolution_establishments" ("invoice_resolution_id", "store_id");

CREATE INDEX IF NOT EXISTS "idx_invoice_resolution_establishments_store"
  ON "invoice_resolution_establishments" ("store_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'invoice_resolution_establishments_resolution_fkey'
  ) THEN
    ALTER TABLE "invoice_resolution_establishments"
      ADD CONSTRAINT "invoice_resolution_establishments_resolution_fkey"
      FOREIGN KEY ("invoice_resolution_id") REFERENCES "invoice_resolutions" ("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'invoice_resolution_establishments_store_fkey'
  ) THEN
    ALTER TABLE "invoice_resolution_establishments"
      ADD CONSTRAINT "invoice_resolution_establishments_store_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores" ("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
