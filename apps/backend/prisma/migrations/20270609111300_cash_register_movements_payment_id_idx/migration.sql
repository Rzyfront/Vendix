-- QUI-1439: al cancelar o anular un pago se buscaba su movimiento recorriendo toda la
-- caja. El índice único parcial que existe no sirve: el tipo llega como parámetro.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "cash_register_movements" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "cash_register_movements_payment_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "cash_register_movements_payment_id_idx"
  ON "cash_register_movements" ("payment_id");
