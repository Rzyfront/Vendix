-- QUI-1377: un documento soporte anulado libera su referencia, para poder crear
-- otro con la misma cuenta de cobro. El índice único deja de contar los anulados.
--
-- DATA IMPACT:
--   Tables affected: vendor_support_documents (solo índices; ninguna fila cambia).
--   Destructive operations: se reemplaza un índice por otro menos estricto. El
--   nuevo se crea antes de quitar el anterior: no hay momento sin protección y
--   no puede fallar por datos, porque el anterior ya impedía repetidos.
--   FK/cascade risk: ninguno (ninguna llave foránea usa ese índice).
--   Idempotency: IF NOT EXISTS / IF EXISTS.

SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX IF NOT EXISTS "vendor_support_documents_org_nit_invoice_live_key"
  ON "vendor_support_documents" ("organization_id", "vendor_nit", "invoice_number")
  WHERE "status" <> 'void';

DROP INDEX IF EXISTS "vendor_support_documents_org_nit_invoice_key";
