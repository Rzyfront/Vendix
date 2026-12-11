-- =====================================================
-- Retención en la fuente: origen de la cuenta de cada concepto (r7 H4)
-- (odd/tasks/cuentas-contables-raiz.md, A24)
-- =====================================================
-- DATA IMPACT:
-- Tables affected:
--   withholding_concepts  ADD COLUMN account_origin (default 'user') and a
--                         one-time UPDATE account_origin = 'system' (no other
--                         column, no INSERT, no DELETE).
--   accounting_entries / accounting_entry_lines / withholding_calculations:
--   NOT touched (posted history stays exactly as it is).
-- Expected row changes:
--   account_origin = 'system' for retefuente concepts whose account_code is
--   the 2365 auxiliary the SYSTEM gives their `applies_to`
--   (RETEFUENTE_ACCOUNT_BY_APPLIES_TO in default-account-mappings.data.ts):
--   purchase 236525, service 236520, fees 236515, rent 236530, other 236570.
--   Those codes were written by the seed, by 20270311090000 and by
--   «crear concepto» without an account; the engine now validates them by
--   meaning in the plan it posts against (the account, its single equivalent
--   or the suspense account with a notice), the same as a mapping with origin
--   'system'. Every other concept stays 'user' (respected as chosen).
--   Runs only when the column did not exist yet, so a re-run never turns a
--   later explicit choice of the merchant back into 'system'.
--   Expected: at most one row per seeded or created retefuente concept.
-- Destructive operations: none.
-- FK/cascade risk: none (account_code and account_origin are plain VARCHAR).
-- Lock: withholding_concepts is small and is not written on every sale;
--   lock_timeout still bounds the wait for the ACCESS EXCLUSIVE lock.
-- Idempotency: ADD COLUMN guarded by information_schema; CHECK guarded by
--   pg_constraint.
-- Approval: correction r7 H4 of PR #1836 (same contract as the mapping
--   origin backfill, 20270312090000).
-- =====================================================

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'withholding_concepts' AND column_name = 'account_origin'
  ) THEN
    ALTER TABLE withholding_concepts
      ADD COLUMN account_origin VARCHAR(10) NOT NULL DEFAULT 'user';

    WITH system_codes(applies_to, code) AS (
      VALUES
        ('purchase', '236525'),
        ('service', '236520'),
        ('fees', '236515'),
        ('rent', '236530'),
        ('other', '236570')
    )
    UPDATE withholding_concepts c
       SET account_origin = 'system'
      FROM system_codes s
     WHERE c.withholding_type = 'retefuente'
       AND c.applies_to::text = s.applies_to
       AND c.account_code = s.code;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'withholding_concepts_account_origin_check'
  ) THEN
    ALTER TABLE withholding_concepts
      ADD CONSTRAINT withholding_concepts_account_origin_check
      CHECK (account_origin IN ('user', 'system'));
  END IF;
END $$;
