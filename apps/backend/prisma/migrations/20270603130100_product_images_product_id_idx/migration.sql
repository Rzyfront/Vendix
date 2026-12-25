-- QUI-1396: la foto de cada plato se buscaba recorriendo las fotos de todas las tiendas.
-- Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. CONCURRENTLY no bloquea lecturas ni
-- escrituras de "product_images" mientras se construye.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "product_images_product_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "product_images_product_id_idx"
  ON "product_images" ("product_id");
