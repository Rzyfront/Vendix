-- =====================================================================
-- FQ5 · RQ5.8 (I-08): «Archivar» una categoría de impuesto ya no la borra.
--
-- DATA IMPACT:
--   Tables affected: tax_categories (schema only: + nullable column)
--   Expected row changes: none (existing rows keep archived_at = NULL = active)
--   Destructive operations: none
--   FK/cascade risk: none
--   Idempotency: ADD COLUMN / CREATE INDEX IF NOT EXISTS
-- =====================================================================

ALTER TABLE "tax_categories" ADD COLUMN IF NOT EXISTS "archived_at" TIMESTAMP(6);

CREATE INDEX IF NOT EXISTS "tax_categories_store_id_archived_at_idx"
  ON "tax_categories"("store_id", "archived_at");
