-- QUI-1382: cuenta del gasto, retenciones elegidas y soporte del proveedor en
-- los documentos soporte de las tiendas. Plan en odd/tasks/documento-soporte-tiendas.md.
--
-- DATA IMPACT:
--   Tables affected: invoices (solo columnas nuevas, opcionales y sin valor por
--   defecto: no se reescribe ninguna fila).
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno (no se crean ni se quitan llaves foráneas).
--   Idempotency: ADD COLUMN IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "invoices"
  ADD COLUMN IF NOT EXISTS "expense_account_code" VARCHAR(20),
  ADD COLUMN IF NOT EXISTS "supplier_withholdings" JSONB,
  ADD COLUMN IF NOT EXISTS "supplier_attachment_key" VARCHAR(500);
