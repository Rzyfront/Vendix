-- DATA IMPACT:
-- Tables affected:
--   subscription_plans (ADD COLUMN vex_editor_enabled BOOLEAN NOT NULL
--                       DEFAULT TRUE; ADD COLUMN auto_accounting_enabled
--                       BOOLEAN NOT NULL DEFAULT FALSE; one-time backfill of
--                       the new auto_accounting_enabled column only)
-- Expected row changes: only the new columns are written.
--   * vex_editor_enabled (Vex in the design editors: apps and pages only,
--     never workflows):
--       TRUE  on every plan (column default). No UPDATE.
--   * auto_accounting_enabled (automatic journal entries of the business
--     flows: sales, purchases, payments, production...; manual accounting is
--     never affected and the accounting module is never hidden):
--       FALSE on the `Vendix Impulsa` and `Emprendedor` lines (every cycle,
--             archived rows included, matched by plan name, plan_group_code
--             or code prefix `vendix-impulsa` / `emprendedor-pro`).
--       TRUE  on every OTHER plan that exists when this migration runs:
--             `Empresarial Pro` and `IA Business` (ticket table) and every
--             plan outside the commercial lines (`trial-default`,
--             `acceso-exclusivo*`, promotional, legacy). Automatic accounting
--             runs today on every plan; those plans must not lose it.
--       FALSE (column default) on plans created AFTER this migration unless
--             Super Admin turns it on (addendum: plans outside the table are
--             false by default).
--       Expected in prod: every row minus the Impulsa/Emprendedor cycles.
--   * The AI workflow switch is NOT a column: `ai_workflow_nodes_enabled` is
--     derived at runtime from the existing `feature_matrix` key
--     `flujos-automatizados-impulsados-con-ia` (QUI-1092 addendum
--     «flujos»). No feature_matrix row is touched.
--   No other column and no other table is touched. No row is deleted.
--   `plan_module_rules` is NOT touched: QUI-1092 stops reading it (no plan
--   hides or blocks a module any more); its rows stay as inert history.
-- Destructive operations: NONE. No DROP, no TRUNCATE, no CASCADE, no DELETE.
-- FK/cascade risk: none; no FK is added or touched.
-- Idempotency: auto_accounting_enabled is added and backfilled inside a block
--   that runs only when the column does not exist yet, so a re-run never
--   overwrites a value an admin already changed from the super-admin form.
--   vex_editor_enabled uses ADD COLUMN IF NOT EXISTS.
-- Approval: QUI-1092 (Rafael: «ningún plan esconde ni bloquea módulos; el plan
--   solo se diferencia por interruptores»; addenda 2-dic 01:48/01:49: Vex in
--   design editors on in every plan; automatic accounting off in Impulsa and
--   Emprendedor, on in Empresarial Pro and IA Business).
--
-- WHY
-- Plans no longer differ by modules (the `plan_module_rules` matrix is
-- retired): every module is open on every plan. They differ only by switches
-- of the plan, editable from Super Admin → Planes, like
-- `electronic_emission_enabled` (QUI-680b). When a switch is off the feature
-- stays visible: Vex answers 403 PLAN_MODULE_NOT_INCLUDED with the upgrade
-- paywall; automatic journal entries are simply not created (manual entries
-- keep working). The plan code list lives only in this one-time backfill,
-- never in runtime code.

ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "vex_editor_enabled" BOOLEAN NOT NULL DEFAULT TRUE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'subscription_plans'
       AND column_name = 'auto_accounting_enabled'
  ) THEN
    ALTER TABLE "subscription_plans"
      ADD COLUMN "auto_accounting_enabled" BOOLEAN NOT NULL DEFAULT FALSE;

    -- Every existing plan keeps the automatic accounting it has today, except
    -- the Impulsa and Emprendedor lines (ticket table), every cycle.
    UPDATE "subscription_plans"
       SET "auto_accounting_enabled" = TRUE
     WHERE NOT (
             "name" IN ('Vendix Impulsa', 'Emprendedor')
          OR COALESCE("plan_group_code", '') IN ('vendix-impulsa', 'emprendedor-pro', 'impulsa', 'emprendedor')
          OR "code" LIKE 'vendix-impulsa%'
          OR "code" LIKE 'emprendedor-pro%'
           );
  END IF;
END
$$;

COMMENT ON COLUMN "subscription_plans"."vex_editor_enabled" IS
  'QUI-1092: true = Vex integrated in the design editors (apps and pages); false = the button stays visible and answers 403 PLAN_MODULE_NOT_INCLUDED (reason vex_editor) with the upgrade paywall. Workflows are governed by the feature_matrix key flujos-automatizados-impulsados-con-ia. Default TRUE on every plan.';

COMMENT ON COLUMN "subscription_plans"."auto_accounting_enabled" IS
  'QUI-1092: true = business flows (sales, purchases, payments, production...) post their automatic journal entries; false = no automatic entry is created, manual accounting stays available and the module is never hidden. Default FALSE for new plans; backfill TRUE on every existing plan except the Vendix Impulsa and Emprendedor lines.';
