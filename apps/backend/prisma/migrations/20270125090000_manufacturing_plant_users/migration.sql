-- QUI-1013 fase 2 — Manufacturing: people with access to a production plant.
--
-- DATA IMPACT:
-- Tables affected:
--   manufacturing_plant_users (NEW, empty): one row per (plant, user) access.
-- Expected row changes: none. No INSERT, UPDATE or DELETE on existing rows: every
--   user starts without assignments and keeps seeing every plant (today's behaviour).
-- Destructive operations: none (no DROP, no TRUNCATE, no DELETE, no UPDATE).
-- FK/cascade risk: none. All new FKs live on the NEW child table and are
--   ON DELETE RESTRICT (store, plant, user): deleting a parent never deletes
--   anything, and plants are deactivated, never deleted.
-- Idempotency: CREATE TABLE/INDEX IF NOT EXISTS and pg_constraint guards on FKs.
--   Running it twice is a no-op.
-- Approval: additive-only migration requested in the QUI-1013 phase 2 brief.

-- 1. Assignment table.
CREATE TABLE IF NOT EXISTS "manufacturing_plant_users" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "plant_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "created_by" INTEGER,
    "created_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "manufacturing_plant_users_pkey" PRIMARY KEY ("id")
);

-- 2. One row per (plant, user); lookups by (store, user) on every request.
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_plant_users_plant_id_user_id_key"
  ON "manufacturing_plant_users"("plant_id", "user_id");
CREATE INDEX IF NOT EXISTS "manufacturing_plant_users_store_id_user_id_idx"
  ON "manufacturing_plant_users"("store_id", "user_id");

-- 3. Foreign keys (guarded).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'manufacturing_plant_users_store_id_fkey') THEN
    ALTER TABLE "manufacturing_plant_users" ADD CONSTRAINT "manufacturing_plant_users_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'manufacturing_plant_users_plant_id_fkey') THEN
    ALTER TABLE "manufacturing_plant_users" ADD CONSTRAINT "manufacturing_plant_users_plant_id_fkey"
      FOREIGN KEY ("plant_id") REFERENCES "manufacturing_plants"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'manufacturing_plant_users_user_id_fkey') THEN
    ALTER TABLE "manufacturing_plant_users" ADD CONSTRAINT "manufacturing_plant_users_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
