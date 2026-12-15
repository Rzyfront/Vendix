-- Importador universal (ODD importador-universal T0.1, S12): tablas del gateway de importación.
-- DATA IMPACT: none. Solo crea 5 tablas nuevas vacías (import_runs, import_sources,
-- import_staging_rows, import_run_items, import_mapping_cache), sus índices y FKs.
-- No modifica ni borra filas existentes; no altera tablas existentes.
-- Destructive operations: none. FK/cascade risk: none — todas las FKs son ON DELETE RESTRICT
-- (sin CASCADE): ni stores/organizations/users ni el run arrastran filas al borrarse.
-- Idempotency: CREATE TABLE/INDEX IF NOT EXISTS y FKs guardadas por pg_constraint.
-- Los hijos referencian el run por (run_id, store_id) → import_runs(id, store_id): una fila
-- no puede declarar una tienda distinta de la de su run.
-- CreateTable
CREATE TABLE IF NOT EXISTS "import_runs" (
    "id" SERIAL NOT NULL,
    "public_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "origin" VARCHAR(8) NOT NULL DEFAULT 'ui',
    "context" JSONB,
    "status" VARCHAR(16) NOT NULL DEFAULT 'uploaded',
    "revision" INTEGER NOT NULL DEFAULT 0,
    "stage_progress" JSONB NOT NULL DEFAULT '[]',
    "ai_usage" JSONB NOT NULL DEFAULT '{"classifier_calls": 0, "llm_tokens": 0, "units_charged": 0}',
    "expires_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "import_sources" (
    "id" SERIAL NOT NULL,
    "run_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "s3_key" VARCHAR(512) NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "file_name" VARCHAR(255) NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "detected_type" VARCHAR(32),
    "deleted_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "import_staging_rows" (
    "id" BIGSERIAL NOT NULL,
    "run_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "table_id" VARCHAR(64) NOT NULL,
    "row_ref" VARCHAR(120) NOT NULL,
    "row_number" INTEGER NOT NULL,
    "data" JSONB NOT NULL DEFAULT '{}',
    "action" VARCHAR(8) NOT NULL,
    "status" VARCHAR(10) NOT NULL,
    "existing_id" INTEGER,
    "errors" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_staging_rows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "import_run_items" (
    "id" BIGSERIAL NOT NULL,
    "run_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "entity" VARCHAR(40) NOT NULL,
    "entity_id" INTEGER NOT NULL,
    "action" VARCHAR(16) NOT NULL,
    "before" JSONB,
    "after_hash" VARCHAR(64),
    "receipt" JSONB,
    "reverted_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_run_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "import_mapping_cache" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "signature_hash" VARCHAR(64) NOT NULL,
    "decision" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_mapping_cache_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "import_runs_public_id_key" ON "import_runs"("public_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_runs_store_id_created_at_idx" ON "import_runs"("store_id", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_runs_store_id_status_idx" ON "import_runs"("store_id", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_runs_expires_at_idx" ON "import_runs"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "import_runs_id_store_id_key" ON "import_runs"("id", "store_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_sources_run_id_idx" ON "import_sources"("run_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_sources_store_id_sha256_idx" ON "import_sources"("store_id", "sha256");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_sources_deleted_at_created_at_idx" ON "import_sources"("deleted_at", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_staging_rows_run_id_table_id_row_number_idx" ON "import_staging_rows"("run_id", "table_id", "row_number");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_staging_rows_run_id_table_id_status_idx" ON "import_staging_rows"("run_id", "table_id", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_run_items_run_id_idx" ON "import_run_items"("run_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_run_items_store_id_entity_entity_id_idx" ON "import_run_items"("store_id", "entity", "entity_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "import_mapping_cache_store_id_signature_hash_key" ON "import_mapping_cache"("store_id", "signature_hash");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_runs_store_id_fkey') THEN
    ALTER TABLE "import_runs" ADD CONSTRAINT "import_runs_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_runs_organization_id_fkey') THEN
    ALTER TABLE "import_runs" ADD CONSTRAINT "import_runs_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_runs_user_id_fkey') THEN
    ALTER TABLE "import_runs" ADD CONSTRAINT "import_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_sources_run_id_store_id_fkey') THEN
    ALTER TABLE "import_sources" ADD CONSTRAINT "import_sources_run_id_store_id_fkey" FOREIGN KEY ("run_id", "store_id") REFERENCES "import_runs"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_staging_rows_run_id_store_id_fkey') THEN
    ALTER TABLE "import_staging_rows" ADD CONSTRAINT "import_staging_rows_run_id_store_id_fkey" FOREIGN KEY ("run_id", "store_id") REFERENCES "import_runs"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_run_items_run_id_store_id_fkey') THEN
    ALTER TABLE "import_run_items" ADD CONSTRAINT "import_run_items_run_id_store_id_fkey" FOREIGN KEY ("run_id", "store_id") REFERENCES "import_runs"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_mapping_cache_store_id_fkey') THEN
    ALTER TABLE "import_mapping_cache" ADD CONSTRAINT "import_mapping_cache_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

