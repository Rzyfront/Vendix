-- QUI-1396: los productos de una categoría se buscaban recorriendo los de todas las tiendas.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "product_categories" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "product_categories_category_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "product_categories_category_id_idx"
  ON "product_categories" ("category_id");
