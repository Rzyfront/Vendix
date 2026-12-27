-- QUI-1439: contar los avisos de la campana abría uno por uno todos los de la tienda.
-- Este índice cuenta los que ve todo el equipo sin leer la tabla.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "notifications" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "notifications_store_broadcast_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "notifications_store_broadcast_idx"
  ON "notifications" ("store_id", "is_read", "type")
  WHERE (("data"->>'target_user_id') IS NULL);
