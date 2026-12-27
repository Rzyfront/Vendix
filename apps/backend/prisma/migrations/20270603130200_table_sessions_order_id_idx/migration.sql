-- QUI-1396: la mesa de una orden se buscaba recorriendo las sesiones de todas las tiendas.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "table_sessions" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "table_sessions_order_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "table_sessions_order_id_idx"
  ON "table_sessions" ("order_id");
