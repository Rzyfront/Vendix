-- QUI-1396: las devoluciones de un artículo se buscaban recorriendo las de todas las tiendas.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "refund_items" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "refund_items_order_item_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "refund_items_order_item_id_idx"
  ON "refund_items" ("order_item_id");
