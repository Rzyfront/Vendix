-- =====================================================================
-- F9 · M5a — Tienda por línea del asiento (schema only).
--
-- ⚠️ MIGRATION ALERT: new nullable column + FK. No existing row changes.
--
-- DATA IMPACT:
--   Tables affected: accounting_entry_lines (new nullable column store_id)
--   Tables preserved: accounting_entries, stores (no UPDATE, no DELETE)
--   Expected row changes: none (no backfill; old lines keep store_id NULL and
--     reports read them through COALESCE(line.store_id, entry.store_id))
--   Destructive operations: none
--   FK/cascade risk: FK to stores(id) ON DELETE RESTRICT (no cascade).
--   Idempotency: ADD COLUMN IF NOT EXISTS / pg_constraint guard.
--
-- Rationale (F9-R5, Rafael Q31 = A · DT-64): each line of an entry carries
-- its store, in a single voucher. New lines copy the header store unless the
-- line brings its own; the cost-center dimension is a separate, later column.
-- =====================================================================

ALTER TABLE "accounting_entry_lines" ADD COLUMN IF NOT EXISTS "store_id" INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'accounting_entry_lines_store_id_fkey'
  ) THEN
    ALTER TABLE "accounting_entry_lines"
      ADD CONSTRAINT "accounting_entry_lines_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
