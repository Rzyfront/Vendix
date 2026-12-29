-- QUI-1461 · Llave Bre-B opcional de la cuenta bancaria, aparte del número.
--
-- DATA IMPACT:
-- Tables affected: bank_accounts (1 columna nueva, opcional)
-- Expected row changes: none. Las cuentas existentes quedan en NULL.
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD COLUMN IF NOT EXISTS

SET LOCAL lock_timeout = '5s';

ALTER TABLE "bank_accounts" ADD COLUMN IF NOT EXISTS "bre_b_key" VARCHAR(100);
