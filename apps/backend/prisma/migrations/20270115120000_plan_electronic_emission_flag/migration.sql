-- DATA IMPACT:
-- Tables affected:
--   subscription_plans (ADD COLUMN electronic_emission_enabled BOOLEAN NULL,
--                       no default; one-time backfill of the new column only)
-- Expected row changes: only the new column is written.
--   * TRUE  on every plan of the Empresarial Pro and IA Business lines
--           (plan_group_code IN ('empresarial-pro','ia-business') or code
--           starting with 'empresarial-pro' / 'ia-business'; all cycles).
--           Expected in prod: 6 rows (3 cycles x 2 lines).
--   * FALSE on every plan of the Vendix Impulsa and Emprendedor lines
--           (plan_group_code IN ('vendix-impulsa','emprendedor-pro') or code
--           starting with 'vendix-impulsa' / 'emprendedor-pro'; every cycle,
--           also cycles created after the matrix seed that carry no
--           plan_module_rules row, and archived rows of the group, so a group
--           never mixes values) and on any other plan that is in the plan
--           matrix (has at least one plan_module_rules row).
--           Expected in prod: 6 live rows (3 cycles x 2 lines).
--   * NULL  on everything else (acceso-exclusivo-*, trial, promotional,
--           legacy): "not defined", the emission gate never restricts them.
--   No other column and no other table is touched. No row is deleted.
-- Destructive operations: NONE. No DROP, no TRUNCATE, no CASCADE, no DELETE.
-- FK/cascade risk: none; no FK is added or touched.
-- Idempotency: ADD COLUMN IF NOT EXISTS; both backfills only write rows whose
--   column is still NULL, so a re-run (or a value an admin already set from
--   the super-admin form) is never overwritten.
-- Approval: QUI-680b (Rafael, 2026-12-01: emission is decided by the plan
--   configuration, not by code).
--
-- WHY
-- QUI-680 opened the fiscal onboarding on every plan and left the plan
-- stopping only the EMISSION of electronic documents and electronic payroll,
-- but the decision still came from the `invoicing`/`payroll` module rows of
-- the matrix (seeded from a code constant). Emission is now a field of the
-- plan, editable from the super-admin panel. The plan code lists live only in
-- this one-time backfill, never in runtime code.

ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "electronic_emission_enabled" BOOLEAN NULL;

COMMENT ON COLUMN "subscription_plans"."electronic_emission_enabled" IS
  'QUI-680b: true = the plan emits electronic documents and electronic payroll; false = emission is blocked (403 PLAN_MODULE_NOT_INCLUDED, reason emission); NULL = not defined, never restricts.';

-- 1) Lines that emit: Empresarial Pro and IA Business, every cycle.
UPDATE "subscription_plans"
   SET "electronic_emission_enabled" = TRUE
 WHERE "electronic_emission_enabled" IS NULL
   AND (
         "plan_group_code" IN ('empresarial-pro', 'ia-business')
      OR "code" LIKE 'empresarial-pro%'
      OR "code" LIKE 'ia-business%'
       );

-- 2) Lines that do not emit: Vendix Impulsa and Emprendedor, every cycle
--    (with or without matrix rows), plus any other plan of the matrix.
UPDATE "subscription_plans" sp
   SET "electronic_emission_enabled" = FALSE
 WHERE sp."electronic_emission_enabled" IS NULL
   AND (
         sp."plan_group_code" IN ('vendix-impulsa', 'emprendedor-pro')
      OR sp."code" LIKE 'vendix-impulsa%'
      OR sp."code" LIKE 'emprendedor-pro%'
      OR EXISTS (
           SELECT 1 FROM "plan_module_rules" r WHERE r."plan_id" = sp."id"
         )
       );
