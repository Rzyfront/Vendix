-- QUI-1330 — valida las FK creadas NOT VALID en 20270430090000.
-- DATA IMPACT: none. Las tablas nacen vacías.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "bank_reconciliation_adjustments"
  VALIDATE CONSTRAINT "bank_reconciliation_adjustments_reconciliation_id_fkey";
ALTER TABLE "bank_reconciliation_adjustments"
  VALIDATE CONSTRAINT "bank_reconciliation_adjustments_accounting_entry_id_fkey";
ALTER TABLE "bank_reconciliation_closings"
  VALIDATE CONSTRAINT "bank_reconciliation_closings_reconciliation_id_fkey";
