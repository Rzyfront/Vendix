-- =============================================================================
-- QUI-1330 — conciliación bancaria: soporte en ventas/gastos y base del cierre
-- -----------------------------------------------------------------------------
-- DATA IMPACT: none. Schema-only, additive.
--   * bank_reconciliation_matches -> ADD COLUMN payment_id, expense_id (NULL)
--   * bank_reconciliations -> ADD COLUMN closing_basis, book_balance (NULL)
--   * FKs con ON DELETE SET NULL: no bloquean ni borran ventas o gastos.
--   * No row updates / deletes / truncates.
--
-- Las FK entran NOT VALID (tocan `payments`, tabla caliente) y se validan en
-- la migración siguiente.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE "bank_reconciliation_matches"
  ADD COLUMN IF NOT EXISTS "payment_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "expense_id" INTEGER;

ALTER TABLE "bank_reconciliations"
  ADD COLUMN IF NOT EXISTS "closing_basis" VARCHAR(10),
  ADD COLUMN IF NOT EXISTS "book_balance" DECIMAL(14, 2);

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_reconciliation_matches_payment_id_fkey'
  ) THEN
    ALTER TABLE "bank_reconciliation_matches"
      ADD CONSTRAINT "bank_reconciliation_matches_payment_id_fkey"
      FOREIGN KEY ("payment_id") REFERENCES "payments"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_reconciliation_matches_expense_id_fkey'
  ) THEN
    ALTER TABLE "bank_reconciliation_matches"
      ADD CONSTRAINT "bank_reconciliation_matches_expense_id_fkey"
      FOREIGN KEY ("expense_id") REFERENCES "expenses"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID;
  END IF;
END $$;

-- Tabla pequeña (no se escribe en la venta): el índice no necesita CONCURRENTLY.
CREATE INDEX IF NOT EXISTS "bank_reconciliation_matches_accounting_entry_id_idx"
  ON "bank_reconciliation_matches"("accounting_entry_id");
CREATE INDEX IF NOT EXISTS "bank_reconciliation_matches_payment_id_idx"
  ON "bank_reconciliation_matches"("payment_id");
CREATE INDEX IF NOT EXISTS "bank_reconciliation_matches_expense_id_idx"
  ON "bank_reconciliation_matches"("expense_id");
