-- Importador universal v2 (ODD importador-universal §4.1, §4.6, unidad u1-01; decisión K1).
-- La migración F0 20270303090000_import_gateway_tables YA está publicada en develop
-- (#1864, entrega O0), así que no se toca (vendix-prisma-migrations Rule 6) y esta
-- migración aditiva lleva sus 5 tablas a la forma v2 y crea las 4 nuevas. Timestamp
-- ≥ 20270315000000 (rango reservado al importador en el contrato de migraciones).
-- Toda base aplica primero la F0 (orden por nombre) y luego esta, sea nueva o no.
--
-- DATA IMPACT:
-- Tables affected: import_runs, import_sources, import_staging_rows, import_run_items,
--   import_mapping_cache (de la F0, sin escritores en producción: main no tiene la F0 y
--   develop solo la tiene desde el 13-dic-2026) y 4 tablas nuevas vacías
--   (import_tables, import_decisions, import_run_effects, import_reverts).
-- Expected row changes: 0 en entornos sin runs de prueba. Si existen runs F0:
--   - import_runs.number (columna NUEVA) se rellena con el correlativo por tienda
--     (row_number() por store_id en orden de created_at, id), solo donde number IS NULL;
--     ninguna otra columna existente cambia de valor.
--   - Las columnas nuevas con DEFAULT constante toman ese valor en las filas existentes
--     (p. ej. import_sources.storage_status = 'pending_upload').
--   - import_sources.detected_type se renombra a format_class (mismos valores).
-- Fail-closed: si import_staging_rows o import_run_items tienen filas F0, la migración
--   aborta ANTES de cualquier cambio (RAISE EXCEPTION): esas filas no se pueden atar a
--   import_tables (table_id nuevo NOT NULL / VARCHAR → BIGINT con FK) y no se borran ni
--   se inventan. Recuperación: Rule 3 (nada aplicado → resolver --rolled-back tras
--   decidir qué hacer con esas filas de prueba con el dueño).
-- Destructive operations: none. Sin DROP TABLE/COLUMN, TRUNCATE ni DELETE. Solo se quita
--   el índice F0 import_staging_rows_run_id_table_id_row_number_idx, que reemplaza el
--   único (table_id, row_number).
-- FK/cascade risk: none. Todas las FKs son ON DELETE RESTRICT (nunca CASCADE).
-- Idempotency: ADD COLUMN/CREATE TABLE/INDEX IF NOT EXISTS, renombre y cambio de tipo
--   guardados por pg_attribute/format_type, FKs guardadas por pg_constraint y el relleno
--   de number con WHERE number IS NULL: aplicarla dos veces seguidas no falla.
-- Tenencia (§4.2 reglas 1-2): cada hija apunta al run con (run_id, store_id) →
--   import_runs(id, store_id) y, entre hijas, (x_id, run_id) → padre(id, run_id).
--   import_decisions.table_id es nullable (MATCH SIMPLE deja pasar NULL).
-- Los valores nuevos de notification_type_enum van en su propia migración
--   (20270315090100_import_notification_types, §4.2 regla 7).
-- lock-audit-ok: solo tablas del importador (frías, sin escritores en producción y
--   vacías o casi); el ensanche de status y el cambio de tipo de table_id (0 filas por
--   el guard) no reescriben datos de negocio; DDL bajo lock_timeout.
SET LOCAL lock_timeout = '5s';

-- Guard fail-closed (ver DATA IMPACT): filas F0 sin tabla a la que atarlas.
DO $$ BEGIN
  IF format_type((SELECT atttypid FROM pg_attribute
                  WHERE attrelid = 'import_staging_rows'::regclass AND attname = 'table_id'
                    AND NOT attisdropped), NULL) = 'character varying'
     AND EXISTS (SELECT 1 FROM "import_staging_rows") THEN
    RAISE EXCEPTION 'import_gateway_tables_v2: import_staging_rows tiene filas F0 con table_id de texto; no se pueden convertir a import_tables. Revisar con el dueño antes de aplicar.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                 WHERE attrelid = 'import_run_items'::regclass AND attname = 'table_id'
                   AND NOT attisdropped)
     AND EXISTS (SELECT 1 FROM "import_run_items") THEN
    RAISE EXCEPTION 'import_gateway_tables_v2: import_run_items tiene filas F0 sin table_id; no se pueden atar a import_tables. Revisar con el dueño antes de aplicar.';
  END IF;
END $$;

-- AlterTable import_runs (F0 → v2)
ALTER TABLE "import_runs"
  ADD COLUMN IF NOT EXISTS "number" INTEGER,
  ADD COLUMN IF NOT EXISTS "lane" VARCHAR(8),
  ADD COLUMN IF NOT EXISTS "row_count" INTEGER,
  ADD COLUMN IF NOT EXISTS "table_count" INTEGER,
  ADD COLUMN IF NOT EXISTS "counters" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS "needs_input_reason" VARCHAR(20),
  ADD COLUMN IF NOT EXISTS "ai_consent" JSONB,
  ADD COLUMN IF NOT EXISTS "ai_estimate" JSONB,
  ADD COLUMN IF NOT EXISTS "ai_resets_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "ai_pause_seq" SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "ai_resume_job_id" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "apply_job_id" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "heartbeat_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "confirmed_revision" INTEGER,
  ADD COLUMN IF NOT EXISTS "confirmed_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "confirmed_by" INTEGER,
  ADD COLUMN IF NOT EXISTS "applied_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "completed_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "undo_until" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "close_reason" VARCHAR(12),
  ADD COLUMN IF NOT EXISTS "cancel_requested_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "failure_code" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "error_detail" JSONB,
  ADD COLUMN IF NOT EXISTS "parent_run_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "split_group_id" UUID,
  ADD COLUMN IF NOT EXISTS "split_part" SMALLINT,
  ADD COLUMN IF NOT EXISTS "vex_row_reservation" JSONB,
  ADD COLUMN IF NOT EXISTS "undo_expiring_notified_at" TIMESTAMPTZ(6);

ALTER TABLE "import_runs" ALTER COLUMN "origin" SET DEFAULT 'importer';

-- Ensanche VARCHAR(16) → VARCHAR(20): solo typmod, sin reescritura.
DO $$ BEGIN
  IF format_type((SELECT atttypid FROM pg_attribute
                  WHERE attrelid = 'import_runs'::regclass AND attname = 'status'
                    AND NOT attisdropped),
                 (SELECT atttypmod FROM pg_attribute
                  WHERE attrelid = 'import_runs'::regclass AND attname = 'status'
                    AND NOT attisdropped)) <> 'character varying(20)' THEN
    ALTER TABLE "import_runs" ALTER COLUMN "status" TYPE VARCHAR(20);
  END IF;
END $$;

-- «#N» de los runs F0 que existan: correlativo por tienda a continuación del mayor
-- number ya asignado en esa tienda (0 si ninguno). Solo filas con number IS NULL.
UPDATE "import_runs" AS r
SET "number" = s."next_number"
FROM (
  SELECT "id",
         COALESCE((SELECT MAX(x."number") FROM "import_runs" x
                   WHERE x."store_id" = n."store_id"), 0)
           + ROW_NUMBER() OVER (PARTITION BY "store_id" ORDER BY "created_at", "id")
           AS "next_number"
  FROM "import_runs" n
  WHERE n."number" IS NULL
) AS s
WHERE r."id" = s."id" AND r."number" IS NULL;

ALTER TABLE "import_runs" ALTER COLUMN "number" SET NOT NULL;

-- AlterTable import_sources (F0 → v2)
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute
             WHERE attrelid = 'import_sources'::regclass AND attname = 'detected_type'
               AND NOT attisdropped)
     AND NOT EXISTS (SELECT 1 FROM pg_attribute
                     WHERE attrelid = 'import_sources'::regclass AND attname = 'format_class'
                       AND NOT attisdropped) THEN
    ALTER TABLE "import_sources" RENAME COLUMN "detected_type" TO "format_class";
  END IF;
END $$;

ALTER TABLE "import_sources"
  ADD COLUMN IF NOT EXISTS "format_class" VARCHAR(16),
  ADD COLUMN IF NOT EXISTS "s3_version_id" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "content_fingerprint" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "mime" VARCHAR(127),
  ADD COLUMN IF NOT EXISTS "page_count" INTEGER,
  ADD COLUMN IF NOT EXISTS "lane" VARCHAR(8),
  ADD COLUMN IF NOT EXISTS "storage_status" VARCHAR(16) NOT NULL DEFAULT 'pending_upload',
  ADD COLUMN IF NOT EXISTS "delete_reason" VARCHAR(16),
  ADD COLUMN IF NOT EXISTS "delete_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "origin_ref" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "chat_attachment_kept" VARCHAR(8),
  ADD COLUMN IF NOT EXISTS "chat_attachment_s3_keys" JSONB,
  ADD COLUMN IF NOT EXISTS "row_count_estimate" INTEGER,
  ADD COLUMN IF NOT EXISTS "pages_total" INTEGER,
  ADD COLUMN IF NOT EXISTS "pages_done" INTEGER,
  ADD COLUMN IF NOT EXISTS "page_modes" JSONB,
  ADD COLUMN IF NOT EXISTS "pages_pending" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
  ADD COLUMN IF NOT EXISTS "pages_failed_ai" JSONB,
  ADD COLUMN IF NOT EXISTS "ai_batches" JSONB,
  ADD COLUMN IF NOT EXISTS "split_group_id" UUID,
  ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- detected_type era VARCHAR(32); format_class es VARCHAR(16) (valores F0: 'sheet',
-- 'csv', 'pdf'…). Si algún valor no cupiera, el ALTER falla y no se aplica nada.
DO $$ BEGIN
  IF format_type((SELECT atttypid FROM pg_attribute
                  WHERE attrelid = 'import_sources'::regclass AND attname = 'format_class'
                    AND NOT attisdropped),
                 (SELECT atttypmod FROM pg_attribute
                  WHERE attrelid = 'import_sources'::regclass AND attname = 'format_class'
                    AND NOT attisdropped)) <> 'character varying(16)' THEN
    ALTER TABLE "import_sources" ALTER COLUMN "format_class" TYPE VARCHAR(16);
  END IF;
END $$;

-- «Dividir»: hermanas sin original propio; s3_key deja de ser obligatorio.
ALTER TABLE "import_sources" ALTER COLUMN "s3_key" DROP NOT NULL;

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

-- AlterTable import_staging_rows (F0 → v2): table_id pasa a BIGINT con FK a
-- import_tables. El guard de arriba asegura 0 filas cuando todavía es texto.
DO $$ BEGIN
  IF format_type((SELECT atttypid FROM pg_attribute
                  WHERE attrelid = 'import_staging_rows'::regclass AND attname = 'table_id'
                    AND NOT attisdropped), NULL) = 'character varying' THEN
    ALTER TABLE "import_staging_rows" ALTER COLUMN "table_id" TYPE BIGINT USING "table_id"::BIGINT;
  END IF;
END $$;

-- Reemplazado por el único (table_id, row_number).
DROP INDEX IF EXISTS "import_staging_rows_run_id_table_id_row_number_idx";

ALTER TABLE "import_staging_rows"
  ADD COLUMN IF NOT EXISTS "group_key" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "raw" JSONB,
  ADD COLUMN IF NOT EXISTS "match_key" VARCHAR(200),
  ADD COLUMN IF NOT EXISTS "edited" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "excluded" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "row_version" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "extraction_confidence" DECIMAL(4,3);

-- AlterTable import_run_items (F0 → v2). table_id NOT NULL sin DEFAULT: el guard de
-- arriba asegura 0 filas cuando la columna todavía no existe.
ALTER TABLE "import_run_items"
  ADD COLUMN IF NOT EXISTS "table_id" BIGINT NOT NULL,
  ADD COLUMN IF NOT EXISTS "row_ref" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "movement" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "group_key" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "undo_mode" VARCHAR(12) NOT NULL DEFAULT 'exact',
  ADD COLUMN IF NOT EXISTS "normalized_row" JSONB,
  ADD COLUMN IF NOT EXISTS "after" JSONB,
  ADD COLUMN IF NOT EXISTS "applied_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN IF NOT EXISTS "revert_status" VARCHAR(16) NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS "revert_reason" VARCHAR(40),
  ADD COLUMN IF NOT EXISTS "revert_message" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "revert_ref" JSONB,
  ADD COLUMN IF NOT EXISTS "revert_id" INTEGER;

-- Asiento histórico (§6.1): el ítem existe antes que la entidad.
ALTER TABLE "import_run_items" ALTER COLUMN "entity_id" DROP NOT NULL;

-- AlterTable import_mapping_cache (F0 → v2, §4.6)
ALTER TABLE "import_mapping_cache"
  ADD COLUMN IF NOT EXISTS "header_keys" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS "hits" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "last_used_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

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
