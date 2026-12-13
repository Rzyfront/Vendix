-- =====================================================
-- C5: cuenta contable de ingreso propia por categoría de producto
-- =====================================================
-- DATA IMPACT:
-- Tables affected: categories (ADD COLUMN, nullable, no default).
-- Expected row changes: none. Existing categories keep account_code = NULL,
--   so invoices keep crediting variant > product > revenue mapping.
-- Destructive operations: none.
-- Idempotency: ADD COLUMN IF NOT EXISTS.
-- =====================================================
-- r3 H12: never queue the POS/sales behind this ALTER (ACCESS EXCLUSIVE).
SET LOCAL lock_timeout = '5s';
ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "account_code" VARCHAR(20);
