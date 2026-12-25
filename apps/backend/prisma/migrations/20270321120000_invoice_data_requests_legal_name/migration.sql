-- QUI-1227: razón social que una empresa da en «Agregar datos de facturación»
-- del checkout sin cuenta. La factura del pedido sale a ese nombre.
-- DATA IMPACT: ninguno. Columna nueva, nullable, sin default ni backfill.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "invoice_data_requests" ADD COLUMN IF NOT EXISTS "legal_name" VARCHAR(255);
