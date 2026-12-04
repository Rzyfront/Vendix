-- =====================================================================
-- FT1 · M5 — Tercero completo e índice de tienda en la línea del asiento
-- (schema only).
--
-- ⚠️ MIGRATION ALERT: two nullable columns and one index on
-- accounting_entry_lines. No row of any existing table changes here; the
-- store backfill is M6 (next migration, its own DATA IMPACT).
--
-- DATA IMPACT:
--   Tables affected: accounting_entry_lines (ADD COLUMN x2, all NULL by
--     default; CREATE INDEX on store_id)
--   Expected row changes: none
--   Destructive operations: none
--   FK/cascade risk: none added here. store_id itself is owned by F9
--     (20270205090000_accounting_entry_lines_store), which creates the column
--     with its FK to stores(id) ON DELETE RESTRICT; this migration runs after
--     it and only indexes the column.
--   Idempotency: ADD COLUMN IF NOT EXISTS, CREATE INDEX IF NOT EXISTS.
--
-- Rationale (FT1 · RT1.2/RT1.6, M5a + M5b):
--   third_party_dv             check digit of the third party NIT
--   third_party_document_type  NIT, CC, CE, ... of the third party
--   store_id index             per-line store breakdown (column from F9)
-- =====================================================================

ALTER TABLE "accounting_entry_lines"
  ADD COLUMN IF NOT EXISTS "third_party_dv" VARCHAR(1),
  ADD COLUMN IF NOT EXISTS "third_party_document_type" VARCHAR(10);

CREATE INDEX IF NOT EXISTS "accounting_entry_lines_store_id_idx"
  ON "accounting_entry_lines" ("store_id");
