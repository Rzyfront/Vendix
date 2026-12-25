-- QUI-1396: las facturas de una orden se buscaban recorriendo todas las de la tienda.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "invoices" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "invoices_order_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "invoices_order_id_idx"
  ON "invoices" ("order_id");
