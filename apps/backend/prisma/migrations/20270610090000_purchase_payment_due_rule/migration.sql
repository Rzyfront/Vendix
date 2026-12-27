-- DATA IMPACT:
-- Tables affected: purchase_orders
-- Expected row changes: 0 (solo ADD COLUMN y ADD CONSTRAINT)
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno (sin FK nuevas)
-- Idempotency: ADD COLUMN IF NOT EXISTS y guarda sobre pg_constraint
-- Approval: QUI-1453 (decisión T173)
--
-- QUI-1453 — cuándo vence una compra a cuotas. Cada compra guarda la regla con
-- la que nació; NULL = la de siempre (30 días). Las compras existentes quedan en
-- NULL: su fecha no cambia.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "purchase_orders"
  ADD COLUMN IF NOT EXISTS "payment_due_rule" VARCHAR(20),
  ADD COLUMN IF NOT EXISTS "payment_due_days" INTEGER,
  ADD COLUMN IF NOT EXISTS "payment_due_rule_custom" BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'purchase_orders_payment_due_rule_check'
      AND conrelid = '"purchase_orders"'::regclass
  ) THEN
    ALTER TABLE "purchase_orders"
      ADD CONSTRAINT "purchase_orders_payment_due_rule_check"
      CHECK (
        "payment_due_rule" IS NULL
        OR "payment_due_rule" IN ('next_installment', 'last_installment')
        OR (
          "payment_due_rule" = 'days'
          AND "payment_due_days" IS NOT NULL
          AND "payment_due_days" BETWEEN 1 AND 365
        )
      ) NOT VALID;
  END IF;
END $$;

-- Las filas existentes tienen NULL: validar no bloquea escrituras.
ALTER TABLE "purchase_orders"
  VALIDATE CONSTRAINT "purchase_orders_payment_due_rule_check";
