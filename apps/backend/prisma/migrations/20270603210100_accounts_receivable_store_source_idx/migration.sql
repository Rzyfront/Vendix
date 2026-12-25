-- QUI-1396: la cartera de una orden se buscaba recorriendo toda la de la tienda.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "accounts_receivable" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "accounts_receivable_store_id_source_type_source_id_idx"; y
-- volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "accounts_receivable_store_id_source_type_source_id_idx"
  ON "accounts_receivable" ("store_id", "source_type", "source_id");
