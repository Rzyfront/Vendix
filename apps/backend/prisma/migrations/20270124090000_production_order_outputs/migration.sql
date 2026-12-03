-- QUI-1013 fase 2 — Manufacturing: one row per production delivery, with its date.
--
-- DATA IMPACT:
-- Tables affected:
--   production_order_outputs (NEW, empty): one row per completion (partial or full).
--   production_order_output_lines (NEW, empty): supplies consumed per delivery.
-- Expected row changes: none. No INSERT, UPDATE or DELETE on existing rows. Orders
--   produced before this migration have no rows; the plant reports attribute them
--   to their `produced_at` (previous behaviour). No backfill.
-- Destructive operations: none (no DROP, no TRUNCATE, no DELETE, no UPDATE).
-- FK/cascade risk: none. All new FKs live on the NEW tables and are
--   ON DELETE RESTRICT: deleting a parent never deletes anything.
-- Idempotency: CREATE TABLE/INDEX IF NOT EXISTS and pg_constraint guards on FKs.
--   Running it twice is a no-op.
-- Approval: additive-only migration requested in the QUI-1013 review r1 brief.

-- 1. Deliveries.
CREATE TABLE IF NOT EXISTS "production_order_outputs" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "production_order_id" INTEGER NOT NULL,
    "plant_id" INTEGER,
    "produced_qty" DECIMAL(12,4) NOT NULL,
    "standard_cost" DECIMAL(14,4),
    "actual_cost" DECIMAL(14,4) NOT NULL DEFAULT 0,
    "produced_at" TIMESTAMP(6) NOT NULL,
    "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "production_order_outputs_pkey" PRIMARY KEY ("id")
);

-- 2. Supplies consumed per delivery.
CREATE TABLE IF NOT EXISTS "production_order_output_lines" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "output_id" INTEGER NOT NULL,
    "plant_id" INTEGER,
    "component_product_id" INTEGER NOT NULL,
    "consumed_qty" DECIMAL(12,4) NOT NULL,
    "total_cost" DECIMAL(14,4) NOT NULL DEFAULT 0,
    "produced_at" TIMESTAMP(6) NOT NULL,
    "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "production_order_output_lines_pkey" PRIMARY KEY ("id")
);

-- 3. Indexes: reports filter by (store, period); joins by order / delivery.
CREATE INDEX IF NOT EXISTS "production_order_outputs_store_id_produced_at_idx"
  ON "production_order_outputs"("store_id", "produced_at");
CREATE INDEX IF NOT EXISTS "production_order_outputs_production_order_id_idx"
  ON "production_order_outputs"("production_order_id");
CREATE INDEX IF NOT EXISTS "production_order_output_lines_store_id_produced_at_idx"
  ON "production_order_output_lines"("store_id", "produced_at");
CREATE INDEX IF NOT EXISTS "production_order_output_lines_output_id_idx"
  ON "production_order_output_lines"("output_id");

-- 4. Foreign keys (guarded).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'production_order_outputs_store_id_fkey') THEN
    ALTER TABLE "production_order_outputs" ADD CONSTRAINT "production_order_outputs_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'production_order_outputs_production_order_id_fkey') THEN
    ALTER TABLE "production_order_outputs" ADD CONSTRAINT "production_order_outputs_production_order_id_fkey"
      FOREIGN KEY ("production_order_id") REFERENCES "production_orders"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'production_order_outputs_plant_id_fkey') THEN
    ALTER TABLE "production_order_outputs" ADD CONSTRAINT "production_order_outputs_plant_id_fkey"
      FOREIGN KEY ("plant_id") REFERENCES "manufacturing_plants"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'production_order_output_lines_store_id_fkey') THEN
    ALTER TABLE "production_order_output_lines" ADD CONSTRAINT "production_order_output_lines_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'production_order_output_lines_output_id_fkey') THEN
    ALTER TABLE "production_order_output_lines" ADD CONSTRAINT "production_order_output_lines_output_id_fkey"
      FOREIGN KEY ("output_id") REFERENCES "production_order_outputs"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'production_order_output_lines_component_product_id_fkey') THEN
    ALTER TABLE "production_order_output_lines" ADD CONSTRAINT "production_order_output_lines_component_product_id_fkey"
      FOREIGN KEY ("component_product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
