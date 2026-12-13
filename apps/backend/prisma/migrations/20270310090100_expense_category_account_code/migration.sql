-- =====================================================
-- C4: cuenta contable propia por categoría de gasto
-- =====================================================
-- DATA IMPACT:
-- Tables affected: expense_categories (ADD COLUMN, nullable, no default).
-- Expected row changes: none. Existing categories keep account_code = NULL,
--   so their expenses keep posting to the expense.*.expense mapping.
-- Destructive operations: none.
-- Idempotency: ADD COLUMN IF NOT EXISTS.
-- =====================================================
-- r3 H12: never queue the POS/sales behind this ALTER (ACCESS EXCLUSIVE).
SET LOCAL lock_timeout = '5s';
ALTER TABLE "expense_categories" ADD COLUMN IF NOT EXISTS "account_code" VARCHAR(20);
