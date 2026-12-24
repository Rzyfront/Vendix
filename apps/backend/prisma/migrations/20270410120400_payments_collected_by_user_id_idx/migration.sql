-- QUI-1284: reportes de cobros por usuario.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia (la columna acaba de crearse, toda nula).
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "payments_collected_by_user_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "payments_collected_by_user_id_idx"
  ON "payments" ("collected_by_user_id");
