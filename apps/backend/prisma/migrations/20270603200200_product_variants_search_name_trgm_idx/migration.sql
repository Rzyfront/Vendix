-- QUI-1396: cada búsqueda de texto del POS recorría las variantes de todas las tiendas.
-- Misma expresión que "products_search_name_trgm_idx"; debe ser idéntica a la de la búsqueda.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "product_variants" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "product_variants_search_name_trgm_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "product_variants_search_name_trgm_idx"
  ON "product_variants" USING gin (public.immutable_unaccent(lower("name")) gin_trgm_ops);
