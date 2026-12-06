-- =====================================================================
-- QUI-1125 · DT-88 (Q2 = A): seal the payroll withholding tracking cutoff.
--
-- DATA IMPACT:
--   Tables affected: platform_settings (1 INSERT, idempotent via ON CONFLICT)
--   Tables preserved: all others (no UPDATE, no DELETE, no schema change)
--   Expected row changes: +1 row in platform_settings
--     (key='payroll_withholdings_tracking_from') if missing
--   Cascade risk: none (insert-only)
--
-- Rationale:
--   Since FQ3 (#1617) approving or paying a payroll run books its labor
--   withholding (withholding_calculations, concept RTE_SALARIOS). Runs
--   approved BEFORE that release were never booked: paying them creates the
--   accrual but not the withholding. Those runs cannot be paid until an
--   accountant regularizes them (PATCH store/payroll/runs/:id/regularize-
--   withholdings).
--
--   The cutoff is the moment this migration runs on each environment
--   (`migrate deploy`), not a hand-written date: `sealed_at` = now() of the
--   deploy. ON CONFLICT DO NOTHING keeps the first seal forever, so re-running
--   the migration (or a later deploy) never moves the cutoff. The row's
--   `created_at` is the audit trail of when it was sealed.
--
--   Runs with `approved_at < sealed_at` (or no `approved_at`) that have
--   retention, no `applied_rules.withholdings_booked` marker and no DIAN
--   acceptance are blocked from being marked as paid.
-- =====================================================================

INSERT INTO "platform_settings" ("key", "value", "description", "created_at", "updated_at")
VALUES (
  'payroll_withholdings_tracking_from',
  jsonb_build_object(
    'sealed_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'reason', 'QUI-1125: payroll runs approved before this moment need their labor withholding regularized before payment'
  ),
  'Payroll withholding tracking cutoff (QUI-1125). Sealed once by migration at deploy time; never edit.',
  now(),
  now()
)
ON CONFLICT ("key") DO NOTHING;
