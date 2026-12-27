-- =============================================================================
-- QUI-1330 — conciliación bancaria: cruce con motivo y de uno a varios
-- -----------------------------------------------------------------------------
-- DATA IMPACT: none. Schema-only, additive.
--   * CREATE TABLE bank_reconciliation_match_items (vacía)
--   * bank_reconciliation_matches -> ADD COLUMN match_reason, support_amount (NULL)
--   * bank_reconciliations -> ADD COLUMN undone_matches (NULL)
--   * El detalle se borra solo con su cruce; ventas, gastos y asientos no se
--     tocan (SET NULL / RESTRICT).
--   * No row updates / deletes / truncates.
--
-- Las FK entran NOT VALID (tocan `payments` y `accounting_entries`, tablas
-- calientes) y se validan en la migración siguiente.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE "bank_reconciliation_matches"
  ADD COLUMN IF NOT EXISTS "match_reason" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "support_amount" DECIMAL(14, 2);

ALTER TABLE "bank_reconciliations"
  ADD COLUMN IF NOT EXISTS "undone_matches" JSONB;

CREATE TABLE IF NOT EXISTS "bank_reconciliation_match_items" (
  "id" SERIAL PRIMARY KEY,
  "match_id" INTEGER NOT NULL,
  "accounting_entry_id" INTEGER,
  "payment_id" INTEGER,
  "expense_id" INTEGER,
  "amount" DECIMAL(14, 2) NOT NULL
);

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_reconciliation_match_items_match_id_fkey'
  ) THEN
    ALTER TABLE "bank_reconciliation_match_items"
      ADD CONSTRAINT "bank_reconciliation_match_items_match_id_fkey"
      FOREIGN KEY ("match_id") REFERENCES "bank_reconciliation_matches"("id")
      ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_reconciliation_match_items_accounting_entry_id_fkey'
  ) THEN
    ALTER TABLE "bank_reconciliation_match_items"
      ADD CONSTRAINT "bank_reconciliation_match_items_accounting_entry_id_fkey"
      FOREIGN KEY ("accounting_entry_id") REFERENCES "accounting_entries"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_reconciliation_match_items_payment_id_fkey'
  ) THEN
    ALTER TABLE "bank_reconciliation_match_items"
      ADD CONSTRAINT "bank_reconciliation_match_items_payment_id_fkey"
      FOREIGN KEY ("payment_id") REFERENCES "payments"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_reconciliation_match_items_expense_id_fkey'
  ) THEN
    ALTER TABLE "bank_reconciliation_match_items"
      ADD CONSTRAINT "bank_reconciliation_match_items_expense_id_fkey"
      FOREIGN KEY ("expense_id") REFERENCES "expenses"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID;
  END IF;
END $$;

-- La tabla nace vacía: los índices no necesitan CONCURRENTLY.
CREATE INDEX IF NOT EXISTS "bank_reconciliation_match_items_match_id_idx"
  ON "bank_reconciliation_match_items"("match_id");
CREATE INDEX IF NOT EXISTS "bank_reconciliation_match_items_accounting_entry_id_idx"
  ON "bank_reconciliation_match_items"("accounting_entry_id");
CREATE INDEX IF NOT EXISTS "bank_reconciliation_match_items_payment_id_idx"
  ON "bank_reconciliation_match_items"("payment_id");
CREATE INDEX IF NOT EXISTS "bank_reconciliation_match_items_expense_id_idx"
  ON "bank_reconciliation_match_items"("expense_id");
