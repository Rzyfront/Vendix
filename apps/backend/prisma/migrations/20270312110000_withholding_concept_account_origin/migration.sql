-- =====================================================
-- Retención en la fuente: origen de la cuenta de cada concepto (r7 H4)
-- (odd/tasks/cuentas-contables-raiz.md, A24)
-- =====================================================
-- DATA IMPACT:
-- Tables affected:
--   withholding_concepts  ADD COLUMN IF NOT EXISTS account_origin (no-op: the
--                         column is added by
--                         20270311090000_withholding_concepts_retefuente_auxiliaries,
--                         which marks 'system' only the concepts it fills
--                         under its name guard) and a CHECK
--                         constraint. No row change.
--   accounting_entries / accounting_entry_lines / withholding_calculations:
--   NOT touched (posted history stays exactly as it is).
-- Expected row changes: none. r9 H1: the former one-time backfill marked
--   'system' every retefuente concept whose account_code was the auxiliary of
--   its `applies_to`, by code only; in production those codes were only ever
--   written by a person (the published seed left the concepts without
--   account), so it is gone.
-- Destructive operations: none.
-- FK/cascade risk: none (account_code and account_origin are plain VARCHAR).
-- Lock: withholding_concepts is small and is not written on every sale;
--   lock_timeout still bounds the wait for the ACCESS EXCLUSIVE lock.
-- Idempotency: ADD COLUMN IF NOT EXISTS; CHECK guarded by pg_constraint.
-- Production dry-run, 2026-12-13 (read-only copy restored locally, see
--   20270310085000): 0 rows changed (withholding_concepts is empty in
--   production). Second run: 0 changes.
-- Approval: correction r7 H4 of PR #1836.
-- Snapshot: data copy for the dry-run taken 2026-12-13 04:58 -05; an RDS
--   snapshot of production is mandatory right before the deploy.
-- =====================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE withholding_concepts
  ADD COLUMN IF NOT EXISTS account_origin VARCHAR(10) NOT NULL DEFAULT 'user';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'withholding_concepts_account_origin_check'
  ) THEN
    ALTER TABLE withholding_concepts
      ADD CONSTRAINT withholding_concepts_account_origin_check
      CHECK (account_origin IN ('user', 'system'));
  END IF;
END $$;
