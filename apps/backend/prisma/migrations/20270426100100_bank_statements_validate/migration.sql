-- QUI-1330 — valida la FK creada NOT VALID en 20270426100000.
-- DATA IMPACT: none. La columna es nueva y está en NULL.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "bank_transactions"
  VALIDATE CONSTRAINT "bank_transactions_bank_statement_id_fkey";
