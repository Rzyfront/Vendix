-- =====================================================================
-- FT1 · M4 — Documento origen del asiento (schema only).
--
-- ⚠️ MIGRATION ALERT: four nullable columns, one self FK and two indexes on
-- accounting_entries. No row of any existing table changes.
--
-- DATA IMPACT:
--   Tables affected: accounting_entries (ADD COLUMN x4, all NULL by default)
--   Expected row changes: none (no UPDATE, no DELETE, no backfill)
--   Destructive operations: none
--   FK/cascade risk: reversal_of_entry_id -> accounting_entries(id)
--     ON DELETE SET NULL (deleting a draft never cascades to its reversal).
--   Idempotency: ADD COLUMN IF NOT EXISTS, CREATE INDEX IF NOT EXISTS,
--     pg_constraint guard on the FK.
--
-- Rationale (FT1 · RT1.6, DT-30/A2): source_type/source_id stay untouched
-- (automatic entries deduplicate by that pair). Traceability uses new columns:
--   source_document_type  catalog key of the business document (invoice,
--                         order, payment, expense, purchase_order, ...)
--   source_document_id    id of that document
--   source_reference      its human number at posting time (e.g. FE-1045)
--   reversal_of_entry_id  original entry of a reversal
-- Historical entries keep NULL and are resolved at read time (P1 = A).
-- =====================================================================

ALTER TABLE "accounting_entries"
  ADD COLUMN IF NOT EXISTS "source_document_type" VARCHAR(40),
  ADD COLUMN IF NOT EXISTS "source_document_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "source_reference" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "reversal_of_entry_id" INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'accounting_entries_reversal_of_entry_id_fkey'
  ) THEN
    ALTER TABLE "accounting_entries"
      ADD CONSTRAINT "accounting_entries_reversal_of_entry_id_fkey"
      FOREIGN KEY ("reversal_of_entry_id") REFERENCES "accounting_entries" ("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "accounting_entries_source_document_idx"
  ON "accounting_entries" ("organization_id", "source_document_type", "source_document_id");

CREATE INDEX IF NOT EXISTS "accounting_entries_reversal_of_entry_id_idx"
  ON "accounting_entries" ("reversal_of_entry_id");
