-- QUI-1398: qué se decidió con los intereses de una venta a crédito en cada devolución.
-- Van aparte de `refunds.amount`, que sigue siendo solo el valor devuelto de la venta.
--
-- DATA IMPACT:
-- Tables affected: refunds (four new columns with a constant default, metadata only)
-- Expected row changes: none
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD COLUMN IF NOT EXISTS
SET LOCAL lock_timeout = '5s';

ALTER TABLE "refunds"
  ADD COLUMN IF NOT EXISTS "interest_refund" DECIMAL(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "interest_forgiven" DECIMAL(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "interest_kept_owed" DECIMAL(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "interest_kept_paid" DECIMAL(12, 2) NOT NULL DEFAULT 0;
