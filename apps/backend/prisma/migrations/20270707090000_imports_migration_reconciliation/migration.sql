-- Importador universal u6-13 (S26b, ODD §18.2): informe de cuadre contra el
-- sistema anterior.
--
-- `import_tables.source_totals`: las cifras de la fila «Total» del archivo, por
-- columna (solo números; nunca un documento ni un nombre).
-- `import_row_outcomes.figures`: lo que valía una fila que no cargó, por línea
-- del informe (solo números). Se escribe al cerrar la carga, cuando la vista
-- previa todavía existe.
-- `import_row_outcomes.record`: huellas de las llaves de la fila (número, tercero,
-- fecha), sus cifras y los ids que dejó, para reconocer el mismo registro en otro
-- archivo de la migración. Cada huella es un HMAC con el secreto del servidor y
-- la tienda; se vacían al borrar los datos de una persona.
-- `import_runs.reconciliation`: lo que traía el archivo y lo que quedó en
-- Vendix por hoja y línea, en el momento de la carga. No se recalcula.
-- `import_migrations`: las importaciones que forman una misma migración y los
-- totales del sistema anterior que escribe la persona.
--
-- DATA IMPACT:
-- Tables affected: import_migrations (nueva), import_tables, import_row_outcomes
--   e import_runs (columnas nuevas, sin DEFAULT)
-- Expected row changes: ninguna
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno; la FK nueva es RESTRICT y lleva la tienda
-- Idempotency: IF NOT EXISTS y guarda de pg_constraint

SET LOCAL lock_timeout = '5s';

ALTER TABLE "import_tables" ADD COLUMN IF NOT EXISTS "source_totals" JSONB;
ALTER TABLE "import_row_outcomes" ADD COLUMN IF NOT EXISTS "figures" JSONB;
ALTER TABLE "import_row_outcomes" ADD COLUMN IF NOT EXISTS "record" JSONB;
ALTER TABLE "import_runs" ADD COLUMN IF NOT EXISTS "reconciliation" JSONB;
ALTER TABLE "import_runs" ADD COLUMN IF NOT EXISTS "migration_id" INTEGER;

CREATE TABLE IF NOT EXISTS "import_migrations" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "source_totals" JSONB NOT NULL DEFAULT '{}',
  "created_by" INTEGER,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "import_migrations_pkey" PRIMARY KEY ("id")
);

-- Destino de la FK compuesta: una importación solo entra en una migración de su tienda.
CREATE UNIQUE INDEX IF NOT EXISTS "import_migrations_id_store_id_key" ON "import_migrations" ("id", "store_id");
CREATE INDEX IF NOT EXISTS "import_migrations_store_id_idx" ON "import_migrations" ("store_id");
CREATE INDEX IF NOT EXISTS "import_runs_store_id_migration_id_idx" ON "import_runs" ("store_id", "migration_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_migrations_store_id_fkey' AND conrelid = '"import_migrations"'::regclass) THEN
    ALTER TABLE "import_migrations" ADD CONSTRAINT "import_migrations_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_migrations_organization_id_fkey' AND conrelid = '"import_migrations"'::regclass) THEN
    ALTER TABLE "import_migrations" ADD CONSTRAINT "import_migrations_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_runs_migration_id_store_id_fkey' AND conrelid = '"import_runs"'::regclass) THEN
    ALTER TABLE "import_runs" ADD CONSTRAINT "import_runs_migration_id_store_id_fkey"
      FOREIGN KEY ("migration_id", "store_id") REFERENCES "import_migrations" ("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
