-- DATA IMPACT:
-- Tables affected:
--   subscription_plans (ADD COLUMN ai_tier VARCHAR(16) NOT NULL DEFAULT 'esencial',
--                       ADD COLUMN ai_monthly_tokens INTEGER NOT NULL DEFAULT 50000000)
-- Expected row changes:
--   Every plan gets IA Esencial (50 M tokens/month) through the column
--   defaults (no row rewrite: constant defaults are metadata-only since
--   PostgreSQL 11).
--   UPDATE by plan code, only on rows still holding the untouched Esencial
--   defaults (re-running never overwrites a value set in super admin):
--     x5  'potenciada' (250 M): empresarial-pro and any empresarial-pro-*,
--                       acceso-exclusivo-annual, plan-acceso-especial,
--                       PLAN-ANUAL-NUEVO                         -> 7 rows in prod
--     x10 'turbo' (500 M): ia-business and any ia-business-*     -> 3 rows in prod
--   Esencial (no UPDATE, defaults): vendix-impulsa*, emprendedor-pro*,
--   trial-default, TRIALEXTEND and every archived or future plan.
-- Destructive operations: NONE. No DROP, no TRUNCATE, no CASCADE, no DELETE.
--   UPDATE statements are scoped by code AND by "still at default".
--   plan_ai_entitlements and ai_feature_flags are NOT touched here.
-- FK/cascade risk: none; no FK is added or touched.
-- Idempotency: ADD COLUMN IF NOT EXISTS; UPDATEs guarded by the default values.
-- Approval: Rafael, 2026-12-02 17:17 (cuotas-ia-planes, ODD aprobado, Fase 1).
--
-- WHY
-- One AI token allowance per store shared by every AI use of the store. The
-- plan stores only its tier and its tokens per month; the week (35 %) and
-- the 5-hour window (10 %) are derived in code, rounded down (R4, R17, R20).

ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "ai_tier" VARCHAR(16) NOT NULL DEFAULT 'esencial';
ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "ai_monthly_tokens" INTEGER NOT NULL DEFAULT 50000000;

COMMENT ON COLUMN "subscription_plans"."ai_tier" IS
  'cuotas-ia-planes: AI badge of the plan (esencial | potenciada | turbo).';
COMMENT ON COLUMN "subscription_plans"."ai_monthly_tokens" IS
  'cuotas-ia-planes: AI tokens per billing month; week 35 %, 5 h 10 % (derived).';

UPDATE "subscription_plans"
SET "ai_tier" = 'potenciada',
    "ai_monthly_tokens" = 250000000,
    "updated_at" = NOW()
WHERE (
    "code" ~ '^empresarial-pro(-.*)?$'
    OR "code" IN ('acceso-exclusivo-annual', 'plan-acceso-especial', 'PLAN-ANUAL-NUEVO')
  )
  AND "ai_tier" = 'esencial'
  AND "ai_monthly_tokens" = 50000000;

UPDATE "subscription_plans"
SET "ai_tier" = 'turbo',
    "ai_monthly_tokens" = 500000000,
    "updated_at" = NOW()
WHERE "code" ~ '^ia-business(-.*)?$'
  AND "ai_tier" = 'esencial'
  AND "ai_monthly_tokens" = 50000000;
