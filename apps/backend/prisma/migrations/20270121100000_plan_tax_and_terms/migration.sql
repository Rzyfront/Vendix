-- DATA IMPACT:
-- Tables affected:
--   subscription_plans (ADD COLUMN tax_rate_pct DECIMAL(5,2) NOT NULL DEFAULT 0,
--                       ADD COLUMN terms_text TEXT NULL,
--                       ADD COLUMN terms_version INTEGER NOT NULL DEFAULT 0,
--                       ADD COLUMN is_api_plan BOOLEAN NOT NULL DEFAULT false)
--   subscription_terms_acceptances (CREATE TABLE, empty)
-- Expected row changes: NONE beyond the column defaults. Every existing plan
--   gets tax_rate_pct = 0 (exempt, as invoiced today), no terms (NULL,
--   version 0) and is_api_plan = false. No UPDATE statement runs.
-- Destructive operations: NONE. No DROP, no TRUNCATE, no CASCADE, no DELETE,
--   no UPDATE.
-- FK/cascade risk: one new FK subscription_terms_acceptances.plan_id ->
--   subscription_plans.id with ON DELETE RESTRICT (an accepted plan can never
--   be hard-deleted silently). No existing FK is touched.
-- Idempotency: ADD COLUMN IF NOT EXISTS / CREATE TABLE IF NOT EXISTS /
--   CREATE INDEX IF NOT EXISTS / guarded ADD CONSTRAINT.
-- Approval: Rafael, 2026-12-02 (PR A: plan tax, terms and API plan flag).
--
-- WHY
-- Plans get a configurable tax percentage (0 today on every plan), their own
-- terms and conditions that the buyer must accept at checkout (who, when and
-- which version is recorded below) and the API-plan flag that the AI quota
-- resolver reads to cap AI at zero.

ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "tax_rate_pct" DECIMAL(5,2) NOT NULL DEFAULT 0;

ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "terms_text" TEXT NULL;

ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "terms_version" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "is_api_plan" BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN "subscription_plans"."tax_rate_pct" IS
  'Tax percentage on the plan price (0-100). 0 = exempt (every plan at creation).';
COMMENT ON COLUMN "subscription_plans"."terms_version" IS
  'Bumps by one each time terms_text changes; stored with each acceptance.';
COMMENT ON COLUMN "subscription_plans"."is_api_plan" IS
  'API plan: the AI quota resolver caps AI at zero.';

CREATE TABLE IF NOT EXISTS "subscription_terms_acceptances" (
  "id" SERIAL NOT NULL,
  "plan_id" INTEGER NOT NULL,
  "store_id" INTEGER NOT NULL,
  "organization_id" INTEGER,
  "user_id" INTEGER,
  "terms_version" INTEGER NOT NULL,
  "terms_hash" VARCHAR(64) NOT NULL,
  "accepted_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "subscription_terms_acceptances_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "subscription_terms_acceptances_store_id_accepted_at_idx"
  ON "subscription_terms_acceptances"("store_id", "accepted_at");

CREATE INDEX IF NOT EXISTS "subscription_terms_acceptances_plan_id_terms_version_idx"
  ON "subscription_terms_acceptances"("plan_id", "terms_version");

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'subscription_terms_acceptances_plan_id_fkey'
  ) THEN
    ALTER TABLE "subscription_terms_acceptances"
      ADD CONSTRAINT "subscription_terms_acceptances_plan_id_fkey"
      FOREIGN KEY ("plan_id") REFERENCES "subscription_plans"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
