-- Importador universal u6-01 (D21, ODD §18.2): el archivo original se conserva.
--
-- Al confirmar, cada fuente se copia a
-- `imports-archive/<organization_id>/<store_id>/<public_id>/<source_id>` y su
-- fila guarda dónde quedó. Solo columnas nuevas, todas NULL: ninguna fila
-- cambia y el código anterior sigue funcionando.
--
-- DATA IMPACT:
-- Tables affected: import_sources (columnas e índice nuevos)
-- Expected row changes: ninguna
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno (sin FK; `archive_deleted_by` es un id de usuario
--   informativo, como `import_runs.confirmed_by`)
-- Idempotency: IF NOT EXISTS en cada sentencia

SET LOCAL lock_timeout = '5s';

ALTER TABLE "import_sources" ADD COLUMN IF NOT EXISTS "archive_key" VARCHAR(512);
ALTER TABLE "import_sources" ADD COLUMN IF NOT EXISTS "archive_version_id" VARCHAR(255);
ALTER TABLE "import_sources" ADD COLUMN IF NOT EXISTS "archived_at" TIMESTAMPTZ(6);
ALTER TABLE "import_sources" ADD COLUMN IF NOT EXISTS "archive_deleted_at" TIMESTAMPTZ(6);
ALTER TABLE "import_sources" ADD COLUMN IF NOT EXISTS "archive_deleted_by" INTEGER;

-- Todas las fuentes de la tienda con la misma copia (padre, hijos, «Dividir»).
CREATE INDEX IF NOT EXISTS "import_sources_store_id_archive_key_idx"
  ON "import_sources" ("store_id", "archive_key");
