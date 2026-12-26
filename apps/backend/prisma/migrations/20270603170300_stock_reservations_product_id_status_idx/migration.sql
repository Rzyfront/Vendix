-- QUI-1396: editar un producto recorría todas las reservas de inventario.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "stock_reservations" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "stock_reservations_product_id_status_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "stock_reservations_product_id_status_idx"
  ON "stock_reservations" ("product_id", "status");
