-- QUI-1450 — banco desde el que pagaron, cuando el aviso lo dice (Nequi).
-- DATA IMPACT:
--   Tables affected: bank_payment_notices (+1 columna NULL). Ninguna fila cambia.
--   Destructive operations: none. FK/cascade risk: none.
--   Hot tables: ninguna (una fila por aviso recibido); columna sin default, solo metadatos.
--   Idempotency: ADD COLUMN IF NOT EXISTS.
SET LOCAL lock_timeout = '5s';
ALTER TABLE "bank_payment_notices" ADD COLUMN IF NOT EXISTS "payer_bank" VARCHAR(80);
