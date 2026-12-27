-- QUI-1396: la dirección de la tienda se buscaba recorriendo todas las direcciones.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "addresses" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "addresses_store_id_type_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "addresses_store_id_type_idx"
  ON "addresses" ("store_id", "type");
