-- QUI-1220: gestor de pipelines, tablero compacto y oportunidades completas.
--
-- DATA IMPACT:
--   Tables affected:
--     crm_pipelines: + sort_order INT DEFAULT 0, is_archived BOOLEAN DEFAULT false,
--       lost_reasons JSONB DEFAULT '[]' (constant defaults: metadata-only, no rewrite).
--     crm_pipeline_stages: + stale_after_days INT NULL.
--     crm_opportunities: + person_type, probability, source, stage_entered_at (all NULL).
--       Existing rows keep NULL; the API falls back to the stage probability and to
--       updated_at for "days in stage". No backfill.
--     NEW: crm_opportunity_assignees, crm_opportunity_products,
--       crm_opportunity_attachments, crm_pipeline_user_prefs.
--   Expected row changes: 0. No DML (no INSERT/UPDATE/DELETE).
--   Destructive operations: none. No DROP, no TRUNCATE.
--   FK/cascade risk: the new tables are leaves (no children). Their
--     opportunity_id -> crm_opportunities, user_id -> users, product_id -> products
--     and pipeline_id -> crm_pipelines are ON DELETE CASCADE: deleting the parent only
--     removes these link rows, never business data. store_id -> stores ON DELETE
--     RESTRICT. uploaded_by_user_id -> users ON DELETE SET NULL.
--   Idempotency: ADD COLUMN IF NOT EXISTS, CREATE TABLE/INDEX IF NOT EXISTS and FKs
--     guarded with pg_constraint. Running it twice is a no-op.

SET LOCAL lock_timeout = '5s';

-- 1. Pipelines: order, archive and lost reasons.
ALTER TABLE "crm_pipelines" ADD COLUMN IF NOT EXISTS "sort_order" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "crm_pipelines" ADD COLUMN IF NOT EXISTS "is_archived" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "crm_pipelines" ADD COLUMN IF NOT EXISTS "lost_reasons" JSONB NOT NULL DEFAULT '[]';

-- 2. Stages: stale alert threshold.
ALTER TABLE "crm_pipeline_stages" ADD COLUMN IF NOT EXISTS "stale_after_days" INTEGER;

-- 3. Opportunities: more information.
ALTER TABLE "crm_opportunities" ADD COLUMN IF NOT EXISTS "person_type" VARCHAR(10);
ALTER TABLE "crm_opportunities" ADD COLUMN IF NOT EXISTS "probability" INTEGER;
ALTER TABLE "crm_opportunities" ADD COLUMN IF NOT EXISTS "source" VARCHAR(20);
ALTER TABLE "crm_opportunities" ADD COLUMN IF NOT EXISTS "stage_entered_at" TIMESTAMP(6);

-- 4. Auxiliary owners.
CREATE TABLE IF NOT EXISTS "crm_opportunity_assignees" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "opportunity_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "crm_opportunity_assignees_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "crm_opportunity_assignees_opportunity_id_user_id_key"
    ON "crm_opportunity_assignees"("opportunity_id", "user_id");
CREATE INDEX IF NOT EXISTS "crm_opportunity_assignees_store_id_user_id_idx"
    ON "crm_opportunity_assignees"("store_id", "user_id");

-- 5. Products of interest.
CREATE TABLE IF NOT EXISTS "crm_opportunity_products" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "opportunity_id" INTEGER NOT NULL,
    "product_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "crm_opportunity_products_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "crm_opportunity_products_opportunity_id_product_id_key"
    ON "crm_opportunity_products"("opportunity_id", "product_id");
CREATE INDEX IF NOT EXISTS "crm_opportunity_products_store_id_product_id_idx"
    ON "crm_opportunity_products"("store_id", "product_id");

-- 6. Attachments (S3 key, never a signed URL).
CREATE TABLE IF NOT EXISTS "crm_opportunity_attachments" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "opportunity_id" INTEGER NOT NULL,
    "file_key" VARCHAR(500) NOT NULL,
    "file_name" VARCHAR(255) NOT NULL,
    "mime_type" VARCHAR(120) NOT NULL,
    "size_bytes" INTEGER NOT NULL DEFAULT 0,
    "uploaded_by_user_id" INTEGER,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "crm_opportunity_attachments_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "crm_opportunity_attachments_opportunity_id_idx"
    ON "crm_opportunity_attachments"("opportunity_id");
CREATE INDEX IF NOT EXISTS "crm_opportunity_attachments_store_id_idx"
    ON "crm_opportunity_attachments"("store_id");

-- 7. Pinned pipeline per user and store.
CREATE TABLE IF NOT EXISTS "crm_pipeline_user_prefs" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "pipeline_id" INTEGER NOT NULL,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "crm_pipeline_user_prefs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "crm_pipeline_user_prefs_store_id_user_id_key"
    ON "crm_pipeline_user_prefs"("store_id", "user_id");
CREATE INDEX IF NOT EXISTS "crm_pipeline_user_prefs_pipeline_id_idx"
    ON "crm_pipeline_user_prefs"("pipeline_id");

-- 8. Foreign keys (guarded).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_opportunity_assignees_store_id_fkey') THEN
    ALTER TABLE "crm_opportunity_assignees" ADD CONSTRAINT "crm_opportunity_assignees_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_opportunity_assignees_opportunity_id_fkey') THEN
    ALTER TABLE "crm_opportunity_assignees" ADD CONSTRAINT "crm_opportunity_assignees_opportunity_id_fkey" FOREIGN KEY ("opportunity_id") REFERENCES "crm_opportunities"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_opportunity_assignees_user_id_fkey') THEN
    ALTER TABLE "crm_opportunity_assignees" ADD CONSTRAINT "crm_opportunity_assignees_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_opportunity_products_store_id_fkey') THEN
    ALTER TABLE "crm_opportunity_products" ADD CONSTRAINT "crm_opportunity_products_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_opportunity_products_opportunity_id_fkey') THEN
    ALTER TABLE "crm_opportunity_products" ADD CONSTRAINT "crm_opportunity_products_opportunity_id_fkey" FOREIGN KEY ("opportunity_id") REFERENCES "crm_opportunities"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_opportunity_products_product_id_fkey') THEN
    ALTER TABLE "crm_opportunity_products" ADD CONSTRAINT "crm_opportunity_products_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_opportunity_attachments_store_id_fkey') THEN
    ALTER TABLE "crm_opportunity_attachments" ADD CONSTRAINT "crm_opportunity_attachments_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_opportunity_attachments_opportunity_id_fkey') THEN
    ALTER TABLE "crm_opportunity_attachments" ADD CONSTRAINT "crm_opportunity_attachments_opportunity_id_fkey" FOREIGN KEY ("opportunity_id") REFERENCES "crm_opportunities"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_opportunity_attachments_uploaded_by_user_id_fkey') THEN
    ALTER TABLE "crm_opportunity_attachments" ADD CONSTRAINT "crm_opportunity_attachments_uploaded_by_user_id_fkey" FOREIGN KEY ("uploaded_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_pipeline_user_prefs_store_id_fkey') THEN
    ALTER TABLE "crm_pipeline_user_prefs" ADD CONSTRAINT "crm_pipeline_user_prefs_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_pipeline_user_prefs_user_id_fkey') THEN
    ALTER TABLE "crm_pipeline_user_prefs" ADD CONSTRAINT "crm_pipeline_user_prefs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_pipeline_user_prefs_pipeline_id_fkey') THEN
    ALTER TABLE "crm_pipeline_user_prefs" ADD CONSTRAINT "crm_pipeline_user_prefs_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "crm_pipelines"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;
END $$;
