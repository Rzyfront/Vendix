-- QUI-1439: los avisos dirigidos a una sola persona, para contar los de la campana.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "notifications" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "notifications_store_target_user_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "notifications_store_target_user_idx"
  ON "notifications" ("store_id", ("data"->>'target_user_id'))
  WHERE (("data"->>'target_user_id') IS NOT NULL);
