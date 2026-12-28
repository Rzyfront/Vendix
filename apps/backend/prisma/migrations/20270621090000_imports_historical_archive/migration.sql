-- Importador universal u6-02 (D21, ODD §18.2): archivo histórico de solo
-- consulta. Cada tabla de un archivo importado queda completa, fila por fila.
--
-- Las filas van en S3, cifradas (`imports-archive/`); aquí solo el índice:
-- `import_archives` (una por tabla) e `import_archive_entries` (una por fila:
-- trozo, fecha, número de documento comercial, HMAC por tienda del documento del
-- tercero, total, estado y registro creado). `import_runs.archive_status` dice si
-- el archivo ya está. NULL = importación anterior a esta versión o sin cargar.
--
-- DATA IMPACT:
-- Tables affected: import_archives e import_archive_entries (nuevas),
--   import_runs (1 columna nueva, sin DEFAULT, y 1 índice parcial vacío)
-- Expected row changes: ninguna
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno; las FK de las tablas nuevas son RESTRICT y llevan
--   la tienda, como en las demás hijas del run
-- Idempotency: IF NOT EXISTS en cada sentencia

SET LOCAL lock_timeout = '5s';

ALTER TABLE "import_runs" ADD COLUMN IF NOT EXISTS "archive_status" VARCHAR(10);

-- Lo que falta por archivar: el reconciliador lo busca cada minuto.
CREATE INDEX IF NOT EXISTS "import_runs_archive_due_idx"
  ON "import_runs" ("id") WHERE "archive_status" IN ('pending', 'writing', 'failed');

CREATE TABLE IF NOT EXISTS "import_archives" (
  "id" SERIAL NOT NULL,
  "run_id" INTEGER NOT NULL,
  "store_id" INTEGER NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "source_id" INTEGER NOT NULL,
  "table_key" VARCHAR(64) NOT NULL,
  "kind" VARCHAR(40) NOT NULL,
  "source_system" VARCHAR(32),
  "name" VARCHAR(255) NOT NULL,
  "columns" JSONB NOT NULL DEFAULT '[]',
  "row_count" INTEGER NOT NULL DEFAULT 0,
  "status" VARCHAR(10) NOT NULL DEFAULT 'pending',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "import_archives_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "import_archives_run_id_store_id_fkey" FOREIGN KEY ("run_id", "store_id")
    REFERENCES "import_runs" ("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "import_archives_source_id_run_id_fkey" FOREIGN KEY ("source_id", "run_id")
    REFERENCES "import_sources" ("id", "run_id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE UNIQUE INDEX IF NOT EXISTS "import_archives_id_store_id_key"
  ON "import_archives" ("id", "store_id");
CREATE UNIQUE INDEX IF NOT EXISTS "import_archives_run_id_source_id_table_key_key"
  ON "import_archives" ("run_id", "source_id", "table_key");
CREATE INDEX IF NOT EXISTS "import_archives_store_id_kind_idx"
  ON "import_archives" ("store_id", "kind");

CREATE TABLE IF NOT EXISTS "import_archive_entries" (
  "id" BIGSERIAL NOT NULL,
  "archive_id" INTEGER NOT NULL,
  "store_id" INTEGER NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "row_number" INTEGER NOT NULL,
  "chunk" INTEGER,
  "entry_date" DATE,
  "document_number" VARCHAR(64),
  "document_hmac" VARCHAR(64),
  "total" DECIMAL(20, 4),
  "state" VARCHAR(12) NOT NULL DEFAULT 'archive_only',
  "reason" VARCHAR(64),
  "entity" VARCHAR(40),
  "entity_id" INTEGER,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "import_archive_entries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "import_archive_entries_archive_id_store_id_fkey" FOREIGN KEY ("archive_id", "store_id")
    REFERENCES "import_archives" ("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

-- Una fila del archivo queda una sola vez, aunque el trabajo se repita.
CREATE UNIQUE INDEX IF NOT EXISTS "import_archive_entries_archive_id_row_number_key"
  ON "import_archive_entries" ("archive_id", "row_number");
CREATE INDEX IF NOT EXISTS "import_archive_entries_store_id_archive_id_row_number_idx"
  ON "import_archive_entries" ("store_id", "archive_id", "row_number");
CREATE INDEX IF NOT EXISTS "import_archive_entries_store_id_document_hmac_idx"
  ON "import_archive_entries" ("store_id", "document_hmac");
CREATE INDEX IF NOT EXISTS "import_archive_entries_store_id_archive_id_entry_date_idx"
  ON "import_archive_entries" ("store_id", "archive_id", "entry_date");
CREATE INDEX IF NOT EXISTS "import_archive_entries_store_id_document_number_idx"
  ON "import_archive_entries" ("store_id", "document_number");
