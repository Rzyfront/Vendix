-- QUI-1330 — valida las FK creadas NOT VALID en 20270429110000.
-- DATA IMPACT: none. La tabla nace vacía.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "bank_reconciliation_match_items"
  VALIDATE CONSTRAINT "bank_reconciliation_match_items_match_id_fkey";
ALTER TABLE "bank_reconciliation_match_items"
  VALIDATE CONSTRAINT "bank_reconciliation_match_items_accounting_entry_id_fkey";
ALTER TABLE "bank_reconciliation_match_items"
  VALIDATE CONSTRAINT "bank_reconciliation_match_items_payment_id_fkey";
ALTER TABLE "bank_reconciliation_match_items"
  VALIDATE CONSTRAINT "bank_reconciliation_match_items_expense_id_fkey";
