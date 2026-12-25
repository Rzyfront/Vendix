-- QUI-1396: cobrar, pagar y entregar buscan las reservas de UNA orden por
-- (reserved_for_id, reserved_for_type) y ningún índice empezaba por ahí: se
-- recorría un índice completo, cada vez más largo con el historial.
-- Sola en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia.
-- Bloqueo: SHARE UPDATE EXCLUSIVE; las ventas siguen leyendo y escribiendo
-- mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "stock_reservations_reserved_for_id_reserved_for_type_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "stock_reservations_reserved_for_id_reserved_for_type_idx"
  ON "stock_reservations" ("reserved_for_id", "reserved_for_type");
