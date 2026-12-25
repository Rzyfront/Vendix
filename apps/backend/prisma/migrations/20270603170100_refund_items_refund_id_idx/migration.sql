-- QUI-1396: los productos de un reembolso se buscaban recorriendo todos los reembolsos.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "refund_items" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "refund_items_refund_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "refund_items_refund_id_idx"
  ON "refund_items" ("refund_id");
