-- QUI-1439: el aviso de citas del día busca una vez para todas las tiendas, cada minuto.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "bookings" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "bookings_date_status_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "bookings_date_status_idx"
  ON "bookings" ("date", "status");
