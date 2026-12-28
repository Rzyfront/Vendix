-- DATA IMPACT:
-- Tables affected: payroll_settlements
-- Expected row changes: 0 (solo ADD COLUMN y ADD CONSTRAINT)
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno (sin FK nuevas)
-- Idempotency: ADD COLUMN IF NOT EXISTS y guarda sobre pg_constraint
-- Approval: QUI-1454 (decisión T173)
--
-- QUI-1454 — en qué mes queda el gasto de una liquidación. Se guarda lo que eligió
-- quien la aprobó y la fecha exacta. NULL = sin elección: el gasto queda el día de la
-- aprobación, como siempre. Las liquidaciones existentes quedan en NULL.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "payroll_settlements"
  ADD COLUMN IF NOT EXISTS "expense_month" VARCHAR(20),
  ADD COLUMN IF NOT EXISTS "expense_date" DATE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'payroll_settlements_expense_month_check'
      AND conrelid = '"payroll_settlements"'::regclass
  ) THEN
    ALTER TABLE "payroll_settlements"
      ADD CONSTRAINT "payroll_settlements_expense_month_check"
      CHECK (
        ("expense_month" IS NULL AND "expense_date" IS NULL)
        OR (
          "expense_month" IS NOT NULL
          AND "expense_date" IS NOT NULL
          AND "expense_month" IN ('termination', 'approval', 'custom')
        )
      ) NOT VALID;
  END IF;
END $$;

-- Las filas existentes tienen NULL: validar no bloquea escrituras.
ALTER TABLE "payroll_settlements"
  VALIDATE CONSTRAINT "payroll_settlements_expense_month_check";
