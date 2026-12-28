-- QUI-1439: traer los tickets de cocina de una orden recorría los de todas las tiendas.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "kitchen_tickets" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "kitchen_tickets_order_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "kitchen_tickets_order_id_idx"
  ON "kitchen_tickets" ("order_id");
