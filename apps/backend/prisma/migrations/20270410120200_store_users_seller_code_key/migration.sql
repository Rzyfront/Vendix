-- QUI-1284: el código de vendedor es único por tienda. Parcial: la mayoría no lo tiene.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia (la columna acaba de crearse, toda nula).
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "store_users_store_id_seller_code_key"; y volver a correr.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "store_users_store_id_seller_code_key"
  ON "store_users" ("store_id", "seller_code")
  WHERE "seller_code" IS NOT NULL;
