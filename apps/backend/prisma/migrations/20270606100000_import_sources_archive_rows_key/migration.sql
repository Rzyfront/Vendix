-- Importador universal u6-23 (ODD §18.1, §18.2; D21): las filas leídas de PDF,
-- fotos, texto libre y tablas escritas a mano se conservan junto al original.
--
-- `archive_rows_key` es la clave de esa copia en imports-archive/:
-- `<org>/<store>/<public_id>/<source_id>.rows.ndjson.gz`. Vacía en los archivos
-- con columnas, que se pueden volver a leer sin IA, y en lo confirmado antes.
--
-- DATA IMPACT:
-- Tables affected: import_sources
-- Expected row changes: none (nullable column without default, metadata only)
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: IF NOT EXISTS
-- Approval: not required (additive)
SET LOCAL lock_timeout = '5s';

ALTER TABLE "import_sources" ADD COLUMN IF NOT EXISTS "archive_rows_key" VARCHAR(512);
