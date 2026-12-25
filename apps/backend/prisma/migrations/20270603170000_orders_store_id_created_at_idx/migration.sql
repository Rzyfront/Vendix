-- QUI-1396: la lista de órdenes ordenaba todas las de la tienda para mostrar una página.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "orders" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "orders_store_id_created_at_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_store_id_created_at_idx"
  ON "orders" ("store_id", "created_at");
