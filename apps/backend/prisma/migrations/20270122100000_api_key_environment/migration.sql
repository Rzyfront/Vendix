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
-- Approval: Rafael, 2026-12-02 (encargo F-B, PR B1: llaves de prueba y producción).
--
-- WHY
-- Each store gets separate test and production API keys (I12). A `test` key
-- (prefix `vdx_test_`) only emits against the store's DIAN habilitación
-- environment and a `live` key (prefix `vdx_live_`) only against production;
-- neither sees the documents of the other.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'api_key_environment_enum') THEN
    CREATE TYPE "api_key_environment_enum" AS ENUM ('test', 'live');
  END IF;
END $$;

ALTER TABLE "store_api_keys"
  ADD COLUMN IF NOT EXISTS "environment" "api_key_environment_enum" NOT NULL DEFAULT 'live';

COMMENT ON COLUMN "store_api_keys"."environment" IS
  'test = DIAN habilitación only (prefix vdx_test_); live = DIAN production only (prefix vdx_live_). Existing keys = live.';

CREATE INDEX IF NOT EXISTS "store_api_keys_store_id_environment_idx"
  ON "store_api_keys" ("store_id", "environment");
