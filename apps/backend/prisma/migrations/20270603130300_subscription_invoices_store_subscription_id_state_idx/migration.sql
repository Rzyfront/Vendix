-- QUI-1396: las facturas de una suscripción se buscaban recorriendo las de todas las tiendas.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "subscription_invoices" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "subscription_invoices_store_subscription_id_state_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "subscription_invoices_store_subscription_id_state_idx"
  ON "subscription_invoices" ("store_subscription_id", "state");
