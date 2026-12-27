-- QUI-1396: las tasas de cada impuesto se buscaban recorriendo las de todas las tiendas.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "tax_rates" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "tax_rates_tax_category_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "tax_rates_tax_category_id_idx"
  ON "tax_rates" ("tax_category_id");
