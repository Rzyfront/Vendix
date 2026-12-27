-- QUI-1439: saber quién subió el comprobante de un pago recorría el historial de la tienda.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "order_events" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "order_events_payment_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "order_events_payment_id_idx"
  ON "order_events" ("payment_id");
