-- DATA IMPACT:
-- Tables affected: none (schema-only).
-- Enum changes: fiscal_obligation_type_enum += 'income_tax_return',
--   'simple_advance_payment', 'simple_annual_return'
--   (idempotent ADD VALUE; values are NOT used in this migration's DDL).
-- Expected row changes: none.
-- Destructive operations: none.
-- FK/cascade risk: none.
-- Idempotency: guarded with ADD VALUE IF NOT EXISTS — safe to re-run.
-- Approval: plan FQ4 aprobado por Rafael (RQ4.7/RQ4.8 · DT-59, P-FQ4.1 = B).

ALTER TYPE "fiscal_obligation_type_enum" ADD VALUE IF NOT EXISTS 'income_tax_return';
ALTER TYPE "fiscal_obligation_type_enum" ADD VALUE IF NOT EXISTS 'simple_advance_payment';
ALTER TYPE "fiscal_obligation_type_enum" ADD VALUE IF NOT EXISTS 'simple_annual_return';
