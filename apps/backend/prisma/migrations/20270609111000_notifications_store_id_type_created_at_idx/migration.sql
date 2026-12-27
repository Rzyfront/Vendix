-- QUI-1439: buscar el último aviso de un tipo recorría todos los avisos de la tienda.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "notifications" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "notifications_store_id_type_created_at_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "notifications_store_id_type_created_at_idx"
  ON "notifications" ("store_id", "type", "created_at" DESC);
