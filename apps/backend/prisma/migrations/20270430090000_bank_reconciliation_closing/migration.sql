-- =============================================================================
-- QUI-1330 — conciliación bancaria: ajustes, cierre con nota e informe
-- -----------------------------------------------------------------------------
-- DATA IMPACT: none. Schema-only, additive.
--   * CREATE TABLE bank_reconciliation_adjustments, bank_reconciliation_closings
--     (vacías)
--   * bank_reconciliations -> ADD COLUMN pending_items (NULL)
--   * bank_transactions -> ADD COLUMN ai_cause, ai_confidence (NULL)
--   * Una conciliación con cierres o ajustes no se puede borrar (RESTRICT).
--   * No row updates / deletes / truncates.
--
-- Las FK entran NOT VALID (tocan `accounting_entries`, tabla caliente) y se
-- validan en la migración siguiente.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE "bank_reconciliations"
  ADD COLUMN IF NOT EXISTS "pending_items" JSONB;

ALTER TABLE "bank_transactions"
  ADD COLUMN IF NOT EXISTS "ai_cause" VARCHAR(30),
  ADD COLUMN IF NOT EXISTS "ai_confidence" DECIMAL(4, 3);

CREATE TABLE IF NOT EXISTS "bank_reconciliation_adjustments" (
  "id" SERIAL PRIMARY KEY,
  "reconciliation_id" INTEGER NOT NULL,
  "concept" VARCHAR(30) NOT NULL,
  "status" VARCHAR(12) NOT NULL,
  "amount" DECIMAL(14, 2) NOT NULL,
  "bank_transaction_ids" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
  "account_id" INTEGER,
  "accounting_entry_id" INTEGER,
  "suggestion" JSONB,
  "decided_by_user_id" INTEGER,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "bank_reconciliation_closings" (
  "id" SERIAL PRIMARY KEY,
  "reconciliation_id" INTEGER NOT NULL,
  "closed_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "closed_by_user_id" INTEGER,
  "note" VARCHAR(1000),
  "report" JSONB NOT NULL,
  "reopened_at" TIMESTAMP(6),
  "reopened_by_user_id" INTEGER,
  "reopen_reason" VARCHAR(500)
);

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_reconciliation_adjustments_reconciliation_id_fkey'
  ) THEN
    ALTER TABLE "bank_reconciliation_adjustments"
      ADD CONSTRAINT "bank_reconciliation_adjustments_reconciliation_id_fkey"
      FOREIGN KEY ("reconciliation_id") REFERENCES "bank_reconciliations"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_reconciliation_adjustments_accounting_entry_id_fkey'
  ) THEN
    ALTER TABLE "bank_reconciliation_adjustments"
      ADD CONSTRAINT "bank_reconciliation_adjustments_accounting_entry_id_fkey"
      FOREIGN KEY ("accounting_entry_id") REFERENCES "accounting_entries"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION NOT VALID;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_reconciliation_closings_reconciliation_id_fkey'
  ) THEN
    ALTER TABLE "bank_reconciliation_closings"
      ADD CONSTRAINT "bank_reconciliation_closings_reconciliation_id_fkey"
      FOREIGN KEY ("reconciliation_id") REFERENCES "bank_reconciliations"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION NOT VALID;
  END IF;
END $$;

-- Las tablas nacen vacías: los índices no necesitan CONCURRENTLY.
CREATE UNIQUE INDEX IF NOT EXISTS "bank_reconciliation_adjustments_accounting_entry_id_key"
  ON "bank_reconciliation_adjustments"("accounting_entry_id");
CREATE INDEX IF NOT EXISTS "bank_reconciliation_adjustments_reconciliation_id_idx"
  ON "bank_reconciliation_adjustments"("reconciliation_id");
CREATE INDEX IF NOT EXISTS "bank_reconciliation_closings_reconciliation_id_idx"
  ON "bank_reconciliation_closings"("reconciliation_id");
