-- QUI-1208 (parte 3): categoría fiscal del producto y marca «excluido de IVA»,
-- que se congela en cada línea de factura.
--
-- DATA IMPACT:
-- Tables affected: products (dos columnas nuevas) e invoice_items (una).
-- Expected row changes: 0. Los productos existentes quedan sin categoría y sin
--   marca, y las facturas existentes sin marca: siguen exactamente igual.
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: IF NOT EXISTS.
-- Bloqueo: tablas calientes. Columna sin valor y columna con valor constante no
--   reescriben la tabla; lock_timeout evita encolar las ventas si está ocupada.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "products"
  ADD COLUMN IF NOT EXISTS "fiscal_category_code" VARCHAR(40),
  ADD COLUMN IF NOT EXISTS "iva_excluded" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "invoice_items"
  ADD COLUMN IF NOT EXISTS "iva_excluded" BOOLEAN NOT NULL DEFAULT false;
