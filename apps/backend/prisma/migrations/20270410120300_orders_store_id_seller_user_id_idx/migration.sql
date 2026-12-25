-- QUI-1284: reportes de ventas por vendedor.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia (la columna acaba de crearse, toda nula).
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "orders_store_id_seller_user_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_store_id_seller_user_id_idx"
  ON "orders" ("store_id", "seller_user_id");
