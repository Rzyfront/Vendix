-- DATA IMPACT:
-- Tables affected:
--   store_api_keys (ADD COLUMN environment api_key_environment_enum
--                   NOT NULL DEFAULT 'live')
--   api_key_environment_enum (CREATE TYPE, values 'test' and 'live')
-- Expected row changes: NONE beyond the column default. Every existing key
--   gets environment = 'live', which is exactly what it is today (only
--   `vdx_live_` keys exist). No UPDATE statement runs.
-- Destructive operations: NONE. No DROP, no TRUNCATE, no CASCADE, no DELETE,
--   no UPDATE.
-- FK/cascade risk: none. No FK is created or touched.
-- Idempotency: guarded CREATE TYPE / ADD COLUMN IF NOT EXISTS /
--   CREATE INDEX IF NOT EXISTS.
-- Scope: plan odd/tasks/vendix-factura-api.md, F-B · B1 (S7, I12):
--   «migración aditiva 20270122100000_api_key_environment, default live».
--
-- WHY
-- Each store gets separate test and production API keys (I12). A `live` key
-- (prefix `vdx_live_`) is the production key, as every key is today. A `test`
-- key (prefix `vdx_test_`) never reaches the DIAN: per decision P26
-- (DECISIONES.md, 2026-12-03 01:10) `/v1` answers it with SIMULATED documents
-- (no numbering, no DIAN, no business rows). That behaviour lives in B2; this
-- migration only stores which environment a key belongs to.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'api_key_environment_enum') THEN
    CREATE TYPE "api_key_environment_enum" AS ENUM ('test', 'live');
  END IF;
END $$;

ALTER TABLE "store_api_keys"
  ADD COLUMN IF NOT EXISTS "environment" "api_key_environment_enum" NOT NULL DEFAULT 'live';

COMMENT ON COLUMN "store_api_keys"."environment" IS
  'live = production key (prefix vdx_live_); test = simulated documents only, never DIAN (prefix vdx_test_, P26). Existing keys = live.';

CREATE INDEX IF NOT EXISTS "store_api_keys_store_id_environment_idx"
  ON "store_api_keys" ("store_id", "environment");
