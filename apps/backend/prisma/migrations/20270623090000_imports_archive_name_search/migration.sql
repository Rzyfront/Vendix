-- Importador universal u6-37 (D21, ODD §18.2): buscar el archivo histórico por
-- el nombre del cliente sin guardar ningún nombre en claro. Cada fila lleva el
-- HMAC por tienda de cada palabra del nombre de su tercero.
--
-- Una columna y no una tabla aparte: medido con 300.000 filas de 4 palabras, la
-- columna y su índice suman 54 MB y una tabla por palabra 245 MB; dos palabras
-- se buscan en 1 ms contra 106 ms.
--
-- DATA IMPACT:
-- Tables affected: import_archive_entries (1 columna nueva, sin DEFAULT, y 1 índice)
-- Expected row changes: ninguna. El archivo histórico (O6) aún no se ha
--   entregado: la tabla llega vacía, por eso el índice no necesita CONCURRENTLY
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno
-- Idempotency: IF NOT EXISTS en cada sentencia

SET LOCAL lock_timeout = '5s';

ALTER TABLE "import_archive_entries" ADD COLUMN IF NOT EXISTS "name_hmacs" VARCHAR(32)[];

CREATE INDEX IF NOT EXISTS "import_archive_entries_name_hmacs_idx"
  ON "import_archive_entries" USING GIN ("name_hmacs");
