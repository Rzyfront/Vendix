-- QUI-1396: cada toque de cocina («Iniciar», «Listo») imputa el consumo del ticket
-- al turno abierto, y para hallar sus movimientos recorría los de todas las tiendas.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "inventory_transactions" mientras se construye; solo espera a
-- que terminen las transacciones abiertas que usan la tabla.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "inventory_transactions_order_item_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "inventory_transactions_order_item_id_idx"
  ON "inventory_transactions" ("order_item_id");
