-- DATA IMPACT:
-- Tables affected:
--   subscription_plans (ADD COLUMN ai_workflow_nodes_enabled BOOLEAN NOT NULL
--                       DEFAULT FALSE; ADD COLUMN vexi_editor_enabled BOOLEAN
--                       NOT NULL DEFAULT TRUE; one-time backfill of the new
--                       ai_workflow_nodes_enabled column only)
-- Expected row changes: only the new columns are written.
--   * ai_workflow_nodes_enabled (AI nodes in workflows: LLM, audio
--     transcription, voice, decision/classification models):
--       TRUE  on every plan of the IA Business line (plan_group_code =
--             'ia-business' or code starting with 'ia-business'; every cycle,
--             archived rows included so a group never mixes values).
--             Expected in prod: 3 rows (3 cycles).
--       FALSE on every other plan (column default).
--   * vexi_editor_enabled (Vexi integrated in the design editors: app editor
--     and, when it exists, the workflow editor «design with Vexi»):
--       TRUE  on every plan (column default). No UPDATE.
--   No other column and no other table is touched. No row is deleted.
--   `plan_module_rules` is NOT touched: QUI-1092 stops reading it (no plan
--   hides or blocks a module any more); its rows stay as inert history.
-- Destructive operations: NONE. No DROP, no TRUNCATE, no CASCADE, no DELETE.
-- FK/cascade risk: none; no FK is added or touched.
-- Idempotency: each column is added and backfilled inside a block that runs
--   only when the column does not exist yet, so a re-run never overwrites a
--   value an admin already changed from the super-admin form.
-- Approval: QUI-1092 (Rafael: «ningún plan esconde ni bloquea módulos; el plan
--   solo se diferencia por interruptores». Defaults from the ticket: AI
--   workflow nodes on only in IA Business; Vexi in editors on in every plan).
--
-- WHY
-- Plans no longer differ by modules (the `plan_module_rules` matrix is
-- retired): every module is open on every plan. They differ only by switches
-- of the plan, editable from Super Admin → Planes, like
-- `electronic_emission_enabled` (QUI-680b). When a switch is off the feature
-- stays visible and its use answers 403 PLAN_MODULE_NOT_INCLUDED with the
-- upgrade paywall. The plan code list lives only in this one-time backfill,
-- never in runtime code.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'subscription_plans'
       AND column_name = 'ai_workflow_nodes_enabled'
  ) THEN
    ALTER TABLE "subscription_plans"
      ADD COLUMN "ai_workflow_nodes_enabled" BOOLEAN NOT NULL DEFAULT FALSE;

    -- Default of the ticket: on only in IA Business, every cycle.
    UPDATE "subscription_plans"
       SET "ai_workflow_nodes_enabled" = TRUE
     WHERE "plan_group_code" = 'ia-business'
        OR "code" LIKE 'ia-business%';
  END IF;
END
$$;

ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "vexi_editor_enabled" BOOLEAN NOT NULL DEFAULT TRUE;

COMMENT ON COLUMN "subscription_plans"."ai_workflow_nodes_enabled" IS
  'QUI-1092: true = AI nodes in workflows (LLM, audio transcription, voice, decision/classification models) can be published and run; false = they stay visible, publishing/running them answers 403 PLAN_MODULE_NOT_INCLUDED (reason ai_workflow_nodes) and existing flows keep their AI nodes paused. Default FALSE; TRUE on IA Business.';

COMMENT ON COLUMN "subscription_plans"."vexi_editor_enabled" IS
  'QUI-1092: true = Vexi integrated in the design editors (app editor, workflow editor design); false = the button stays visible and answers 403 PLAN_MODULE_NOT_INCLUDED (reason vexi_editor) with the upgrade paywall. Default TRUE on every plan.';
