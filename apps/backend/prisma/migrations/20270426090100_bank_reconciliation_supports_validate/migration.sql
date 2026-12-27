-- QUI-1330 — valida las FK creadas NOT VALID en 20270426090000.
-- DATA IMPACT: none. Las columnas son nuevas y están en NULL.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "bank_reconciliation_matches"
  VALIDATE CONSTRAINT "bank_reconciliation_matches_payment_id_fkey";
ALTER TABLE "bank_reconciliation_matches"
  VALIDATE CONSTRAINT "bank_reconciliation_matches_expense_id_fkey";
