-- QUI-1439: numerar cada venta POS y cada mesa leía todas las órdenes de la tienda con la
-- numeración bloqueada. La consulta está en pos-order-number.util.ts y debe repetir
-- estas mismas expresiones.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "orders" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "orders_store_pos_sequence_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_store_pos_sequence_idx"
  ON "orders" (
    "store_id",
    split_part("order_number", '-', 2),
    (split_part("order_number", '-', 3)::numeric)
  )
  WHERE "order_number" ~ '^POS-[0-9]{4}-[0-9]+$';
