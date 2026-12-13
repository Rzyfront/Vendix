-- Importador universal v2 (ODD importador-universal §4.6, unidad u1-01; decisión K1).
-- Reemplaza la migración F0 20270303090000_import_gateway_tables, que nunca se aplicó a
-- una base compartida ni se publicó (no está en develop ni en main). La carpeta se renombra
-- a un timestamp posterior a la última migración de develop (20270313090000) para que se
-- aplique en orden; sigue siendo una sola migración de tablas (K1). Si un entorno
-- compartido ya hubiera aplicado la F0, allí se agregaría una migración aditiva aparte
-- (vendix-prisma-migrations, Rule 6).
--
-- DATA IMPACT: none.
-- Tables affected: solo crea 9 tablas nuevas vacías (import_runs, import_sources,
--   import_tables, import_decisions, import_staging_rows, import_run_items,
--   import_run_effects, import_reverts, import_mapping_cache), sus índices y FKs.
-- Expected row changes: 0. No modifica, mueve ni borra filas; no altera tablas existentes.
-- Destructive operations: none (sin DROP, TRUNCATE, DELETE ni UPDATE).
-- FK/cascade risk: none. Todas las FKs son ON DELETE RESTRICT (nunca CASCADE): ni
--   stores/organizations/users ni el run arrastran filas al borrarse.
-- Idempotency: CREATE TABLE/INDEX IF NOT EXISTS y cada FK guardada por pg_constraint;
--   `prisma migrate deploy` dos veces seguidas no falla.
-- Tenencia (§4.2 reglas 1-2): cada hija apunta al run con (run_id, store_id) →
--   import_runs(id, store_id) y, entre hijas, (x_id, run_id) → padre(id, run_id):
--   ningún hijo del run A cuelga de una tabla, ítem o deshacer del run B, ni declara
--   otra tienda. import_decisions.table_id es nullable (MATCH SIMPLE deja pasar NULL).
-- Los valores nuevos de notification_type_enum van en su propia migración
--   (20270314090000_import_notification_types, §4.2 regla 7).
-- lock-audit-ok: tablas nuevas y vacías; las FKs a stores/organizations/users solo
--   validan filas de la tabla nueva (0 filas) y toman su lock bajo lock_timeout.
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE IF NOT EXISTS "import_runs" (
    "id" SERIAL NOT NULL,
    "public_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "number" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "origin" VARCHAR(8) NOT NULL DEFAULT 'importer',
    "context" JSONB,
    "status" VARCHAR(20) NOT NULL DEFAULT 'uploaded',
    "revision" INTEGER NOT NULL DEFAULT 0,
    "stage_progress" JSONB NOT NULL DEFAULT '[]',
    "lane" VARCHAR(8),
    "row_count" INTEGER,
    "table_count" INTEGER,
    "counters" JSONB NOT NULL DEFAULT '{}',
    "needs_input_reason" VARCHAR(20),
    "ai_consent" JSONB,
    "ai_estimate" JSONB,
    "ai_usage" JSONB NOT NULL DEFAULT '{"classifier_calls": 0, "llm_tokens": 0, "units_charged": 0}',
    "ai_resets_at" TIMESTAMPTZ(6),
    "ai_pause_seq" SMALLINT NOT NULL DEFAULT 0,
    "ai_resume_job_id" VARCHAR(64),
    "apply_job_id" VARCHAR(64),
    "heartbeat_at" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6),
    "confirmed_revision" INTEGER,
    "confirmed_at" TIMESTAMPTZ(6),
    "confirmed_by" INTEGER,
    "applied_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "undo_until" TIMESTAMPTZ(6),
    "close_reason" VARCHAR(12),
    "cancel_requested_at" TIMESTAMPTZ(6),
    "failure_code" VARCHAR(32),
    "error_detail" JSONB,
    "parent_run_id" INTEGER,
    "split_group_id" UUID,
    "split_part" SMALLINT,
    "vex_row_reservation" JSONB,
    "undo_expiring_notified_at" TIMESTAMPTZ(6),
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
    "s3_key" VARCHAR(512),
    "s3_version_id" VARCHAR(255),
    "sha256" VARCHAR(64) NOT NULL,
    "content_fingerprint" VARCHAR(64),
    "file_name" VARCHAR(255) NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "format_class" VARCHAR(16),
    "mime" VARCHAR(127),
    "page_count" INTEGER,
    "lane" VARCHAR(8),
    "storage_status" VARCHAR(16) NOT NULL DEFAULT 'pending_upload',
    "delete_reason" VARCHAR(16),
    "delete_attempts" INTEGER NOT NULL DEFAULT 0,
    "deleted_at" TIMESTAMPTZ(6),
    "origin_ref" VARCHAR(64),
    "chat_attachment_kept" VARCHAR(8),
    "chat_attachment_s3_keys" JSONB,
    "row_count_estimate" INTEGER,
    "pages_total" INTEGER,
    "pages_done" INTEGER,
    "page_modes" JSONB,
    "pages_pending" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "pages_failed_ai" JSONB,
    "ai_batches" JSONB,
    "split_group_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "import_tables" (
    "id" BIGSERIAL NOT NULL,
    "run_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "source_id" INTEGER NOT NULL,
    "table_key" VARCHAR(64) NOT NULL,
    "locator" VARCHAR(120),
    "target_key" VARCHAR(40),
    "movement" VARCHAR(32),
    "source_system" VARCHAR(32),
    "column_map" JSONB NOT NULL DEFAULT '[]',
    "decided_by" JSONB,
    "confidence" DECIMAL(4,3),
    "signature_hash" VARCHAR(64),
    "status" VARCHAR(16) NOT NULL DEFAULT 'pending',
    "deferred_kind" VARCHAR(32),
    "unsupported_kind" VARCHAR(32),
    "is_manual" BOOLEAN NOT NULL DEFAULT false,
    "layout" VARCHAR(8),
    "layout_ops" JSONB,
    "document_header" JSONB,
    "classifier_payload" JSONB,
    "atomicity" VARCHAR(8),
    "row_count" INTEGER NOT NULL DEFAULT 0,
    "apply_order" INTEGER,
    "apply_cursor" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_tables_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "import_decisions" (
    "id" BIGSERIAL NOT NULL,
    "run_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "table_id" BIGINT,
    "kind" VARCHAR(32) NOT NULL,
    "impact" VARCHAR(8) NOT NULL,
    "options" JSONB NOT NULL DEFAULT '[]',
    "suggested" JSONB,
    "suggested_by" VARCHAR(16),
    "chosen" JSONB,
    "chosen_by" VARCHAR(16),
    "chosen_at" TIMESTAMPTZ(6),
    "status" VARCHAR(12) NOT NULL DEFAULT 'open',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "import_staging_rows" (
    "id" BIGSERIAL NOT NULL,
    "run_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "table_id" BIGINT NOT NULL,
    "row_ref" VARCHAR(120) NOT NULL,
    "row_number" INTEGER NOT NULL,
    "group_key" VARCHAR(120),
    "data" JSONB NOT NULL DEFAULT '{}',
    "raw" JSONB,
    "match_key" VARCHAR(200),
    "action" VARCHAR(8) NOT NULL,
    "status" VARCHAR(10) NOT NULL,
    "existing_id" INTEGER,
    "errors" JSONB NOT NULL DEFAULT '[]',
    "edited" BOOLEAN NOT NULL DEFAULT false,
    "excluded" BOOLEAN NOT NULL DEFAULT false,
    "row_version" INTEGER NOT NULL DEFAULT 0,
    "extraction_confidence" DECIMAL(4,3),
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
    "table_id" BIGINT NOT NULL,
    "row_ref" VARCHAR(120),
    "entity" VARCHAR(40) NOT NULL,
    "entity_id" INTEGER,
    "action" VARCHAR(16) NOT NULL,
    "movement" VARCHAR(32),
    "group_key" VARCHAR(120),
    "undo_mode" VARCHAR(12) NOT NULL DEFAULT 'exact',
    "normalized_row" JSONB,
    "before" JSONB,
    "after" JSONB,
    "after_hash" VARCHAR(64),
    "receipt" JSONB,
    "applied_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revert_status" VARCHAR(16) NOT NULL DEFAULT 'pending',
    "revert_reason" VARCHAR(40),
    "revert_message" VARCHAR(120),
    "revert_ref" JSONB,
    "revert_id" INTEGER,
    "reverted_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_run_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "import_run_effects" (
    "id" BIGSERIAL NOT NULL,
    "run_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "item_id" BIGINT NOT NULL,
    "kind" VARCHAR(32) NOT NULL,
    "ref_table" VARCHAR(40) NOT NULL,
    "ref_id" INTEGER,
    "product_id" INTEGER,
    "variant_id" INTEGER,
    "location_id" INTEGER,
    "qty" DECIMAL,
    "amount" DECIMAL,
    "value_before" DECIMAL,
    "value_after" DECIMAL,
    "ref_status" VARCHAR(20),
    "compensated_by_ref_id" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_run_effects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "import_reverts" (
    "id" SERIAL NOT NULL,
    "public_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "run_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "scope" VARCHAR(12) NOT NULL,
    "scope_detail" JSONB,
    "status" VARCHAR(12) NOT NULL DEFAULT 'previewing',
    "counts" JSONB NOT NULL DEFAULT '{}',
    "cursor" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMPTZ(6),
    "finished_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_reverts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "import_mapping_cache" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "signature_hash" VARCHAR(64) NOT NULL,
    "header_keys" JSONB NOT NULL DEFAULT '[]',
    "decision" JSONB NOT NULL,
    "hits" INTEGER NOT NULL DEFAULT 0,
    "last_used_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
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
CREATE UNIQUE INDEX IF NOT EXISTS "import_runs_store_id_number_key" ON "import_runs"("store_id", "number");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_sources_run_id_idx" ON "import_sources"("run_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_sources_store_id_sha256_idx" ON "import_sources"("store_id", "sha256");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_sources_store_id_content_fingerprint_idx" ON "import_sources"("store_id", "content_fingerprint");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_sources_storage_status_created_at_idx" ON "import_sources"("storage_status", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_sources_split_group_id_idx" ON "import_sources"("split_group_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "import_sources_id_run_id_key" ON "import_sources"("id", "run_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_tables_run_id_apply_order_idx" ON "import_tables"("run_id", "apply_order");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "import_tables_id_run_id_key" ON "import_tables"("id", "run_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "import_tables_run_id_source_id_table_key_key" ON "import_tables"("run_id", "source_id", "table_key");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_decisions_run_id_status_idx" ON "import_decisions"("run_id", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_decisions_table_id_idx" ON "import_decisions"("table_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_staging_rows_run_id_table_id_status_idx" ON "import_staging_rows"("run_id", "table_id", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_staging_rows_run_id_table_id_match_key_idx" ON "import_staging_rows"("run_id", "table_id", "match_key");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_staging_rows_run_id_group_key_idx" ON "import_staging_rows"("run_id", "group_key");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "import_staging_rows_table_id_row_number_key" ON "import_staging_rows"("table_id", "row_number");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_run_items_run_id_idx" ON "import_run_items"("run_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_run_items_store_id_entity_entity_id_idx" ON "import_run_items"("store_id", "entity", "entity_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_run_items_run_id_table_id_idx" ON "import_run_items"("run_id", "table_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_run_items_run_id_revert_status_idx" ON "import_run_items"("run_id", "revert_status");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "import_run_items_id_run_id_key" ON "import_run_items"("id", "run_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "import_run_items_run_id_entity_entity_id_action_key" ON "import_run_items"("run_id", "entity", "entity_id", "action");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_run_effects_run_id_kind_idx" ON "import_run_effects"("run_id", "kind");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_run_effects_store_id_ref_table_ref_id_idx" ON "import_run_effects"("store_id", "ref_table", "ref_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_run_effects_item_id_idx" ON "import_run_effects"("item_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "import_reverts_public_id_key" ON "import_reverts"("public_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_reverts_run_id_status_idx" ON "import_reverts"("run_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "import_reverts_id_run_id_key" ON "import_reverts"("id", "run_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "import_mapping_cache_last_used_at_idx" ON "import_mapping_cache"("last_used_at");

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
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_runs_parent_run_id_store_id_fkey') THEN
    ALTER TABLE "import_runs" ADD CONSTRAINT "import_runs_parent_run_id_store_id_fkey" FOREIGN KEY ("parent_run_id", "store_id") REFERENCES "import_runs"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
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
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_tables_run_id_store_id_fkey') THEN
    ALTER TABLE "import_tables" ADD CONSTRAINT "import_tables_run_id_store_id_fkey" FOREIGN KEY ("run_id", "store_id") REFERENCES "import_runs"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_tables_source_id_run_id_fkey') THEN
    ALTER TABLE "import_tables" ADD CONSTRAINT "import_tables_source_id_run_id_fkey" FOREIGN KEY ("source_id", "run_id") REFERENCES "import_sources"("id", "run_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_decisions_run_id_store_id_fkey') THEN
    ALTER TABLE "import_decisions" ADD CONSTRAINT "import_decisions_run_id_store_id_fkey" FOREIGN KEY ("run_id", "store_id") REFERENCES "import_runs"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_decisions_table_id_run_id_fkey') THEN
    ALTER TABLE "import_decisions" ADD CONSTRAINT "import_decisions_table_id_run_id_fkey" FOREIGN KEY ("table_id", "run_id") REFERENCES "import_tables"("id", "run_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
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
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_staging_rows_table_id_run_id_fkey') THEN
    ALTER TABLE "import_staging_rows" ADD CONSTRAINT "import_staging_rows_table_id_run_id_fkey" FOREIGN KEY ("table_id", "run_id") REFERENCES "import_tables"("id", "run_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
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
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_run_items_table_id_run_id_fkey') THEN
    ALTER TABLE "import_run_items" ADD CONSTRAINT "import_run_items_table_id_run_id_fkey" FOREIGN KEY ("table_id", "run_id") REFERENCES "import_tables"("id", "run_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_run_items_revert_id_run_id_fkey') THEN
    ALTER TABLE "import_run_items" ADD CONSTRAINT "import_run_items_revert_id_run_id_fkey" FOREIGN KEY ("revert_id", "run_id") REFERENCES "import_reverts"("id", "run_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_run_effects_run_id_store_id_fkey') THEN
    ALTER TABLE "import_run_effects" ADD CONSTRAINT "import_run_effects_run_id_store_id_fkey" FOREIGN KEY ("run_id", "store_id") REFERENCES "import_runs"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_run_effects_item_id_run_id_fkey') THEN
    ALTER TABLE "import_run_effects" ADD CONSTRAINT "import_run_effects_item_id_run_id_fkey" FOREIGN KEY ("item_id", "run_id") REFERENCES "import_run_items"("id", "run_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_reverts_run_id_store_id_fkey') THEN
    ALTER TABLE "import_reverts" ADD CONSTRAINT "import_reverts_run_id_store_id_fkey" FOREIGN KEY ("run_id", "store_id") REFERENCES "import_runs"("id", "store_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_reverts_user_id_fkey') THEN
    ALTER TABLE "import_reverts" ADD CONSTRAINT "import_reverts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'import_mapping_cache_store_id_fkey') THEN
    ALTER TABLE "import_mapping_cache" ADD CONSTRAINT "import_mapping_cache_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- Índices parciales (§4.2 regla 4, §4.6) que Prisma no expresa en schema.prisma.

-- Fusión de ítems de u2-05: un solo ítem created/updated por entidad y run
-- (INSERT … ON CONFLICT (run_id, entity, entity_id) WHERE action IN (…) DO UPDATE).
CREATE UNIQUE INDEX IF NOT EXISTS "import_run_items_run_entity_created_updated_key"
  ON "import_run_items"("run_id", "entity", "entity_id")
  WHERE "action" IN ('created', 'updated');

-- Cierre en undo_until y aviso D-1 (u2-11, u3-13).
CREATE INDEX IF NOT EXISTS "import_runs_undo_until_idx"
  ON "import_runs"("undo_until")
  WHERE "undo_until" IS NOT NULL;

-- Reanudación programada de la pausa ai_quota (u4-05).
CREATE INDEX IF NOT EXISTS "import_runs_ai_resets_at_needs_input_idx"
  ON "import_runs"("ai_resets_at")
  WHERE "status" = 'needs_input';

-- Runs hermanos de «Dividir en 2» (u2-10).
CREATE INDEX IF NOT EXISTS "import_runs_split_group_id_idx"
  ON "import_runs"("split_group_id")
  WHERE "split_group_id" IS NOT NULL;

-- Reconciliador de cargas y deshaceres sin latido (§13.4).
CREATE INDEX IF NOT EXISTS "import_runs_status_heartbeat_at_active_idx"
  ON "import_runs"("status", "heartbeat_at")
  WHERE "status" IN ('applying', 'reverting');
