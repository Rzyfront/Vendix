-- Importador universal u6-21 (D21/R6, ODD §18.1): resultado de cada fila del
-- archivo y recuento de la importación, que se conservan.
--
-- `import_row_outcomes` guarda una fila por cada fila recibida: su número, qué
-- pasó con ella y el código del motivo. Sin nombres, documentos ni valores, así
-- que la purga de D15 no la toca. `import_runs.tally` guarda el recuento por
-- tabla y total. NULL = importación anterior a esta versión o sin cargar.
--
-- DATA IMPACT:
-- Tables affected: import_row_outcomes (nueva), import_runs (1 columna nueva,
--   sin DEFAULT)
-- Expected row changes: ninguna
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno; las dos FK de la tabla nueva son RESTRICT, como en
--   las demás hijas del run
-- Idempotency: IF NOT EXISTS en cada sentencia

SET LOCAL lock_timeout = '5s';

ALTER TABLE "import_runs" ADD COLUMN IF NOT EXISTS "tally" JSONB;

CREATE TABLE IF NOT EXISTS "import_row_outcomes" (
  "id" BIGSERIAL NOT NULL,
  "run_id" INTEGER NOT NULL,
  "store_id" INTEGER NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "source_id" INTEGER NOT NULL,
  "table_key" VARCHAR(64) NOT NULL,
  "row_number" INTEGER NOT NULL,
  "outcome" VARCHAR(12) NOT NULL,
  "failure_code" VARCHAR(64),
  "matched_by" VARCHAR(16),
  "entity" VARCHAR(40),
  "entity_id" INTEGER,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "import_row_outcomes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "import_row_outcomes_run_id_store_id_fkey" FOREIGN KEY ("run_id", "store_id")
    REFERENCES "import_runs" ("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "import_row_outcomes_source_id_run_id_fkey" FOREIGN KEY ("source_id", "run_id")
    REFERENCES "import_sources" ("id", "run_id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

-- Una fila del archivo tiene un solo resultado.
CREATE UNIQUE INDEX IF NOT EXISTS "import_row_outcomes_run_id_source_id_table_key_row_number_key"
  ON "import_row_outcomes" ("run_id", "source_id", "table_key", "row_number");

CREATE INDEX IF NOT EXISTS "import_row_outcomes_store_id_run_id_outcome_idx"
  ON "import_row_outcomes" ("store_id", "run_id", "outcome");
