-- =============================================================================
-- QUI-1330 — conciliación bancaria: extracto original
-- -----------------------------------------------------------------------------
-- DATA IMPACT: none. Schema-only, additive.
--   * CREATE TABLE bank_statements (vacía)
--   * bank_transactions -> ADD COLUMN bank_statement_id (NULL)
--   * FK a bank_accounts con ON DELETE RESTRICT y a bank_transactions con
--     ON DELETE SET NULL: nada se borra en cadena.
--   * No row updates / deletes / truncates.
--
-- La FK sobre bank_transactions entra NOT VALID y se valida en la migración
-- siguiente.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "bank_statements" (
  "id" SERIAL PRIMARY KEY,
  "organization_id" INTEGER NOT NULL,
  "bank_account_id" INTEGER NOT NULL,
  "store_id" INTEGER,
  "created_by_user_id" INTEGER,
  "file_name" VARCHAR(255) NOT NULL,
  "file_size" INTEGER NOT NULL,
  "file_sha256" VARCHAR(64) NOT NULL,
  "s3_key" VARCHAR(512),
  "status" VARCHAR(12) NOT NULL,
  "read_method" VARCHAR(8) NOT NULL DEFAULT 'rules',
  "bank_code" VARCHAR(20),
  "period_start" DATE,
  "period_end" DATE,
  "opening_balance" DECIMAL(14, 2),
  "closing_balance" DECIMAL(14, 2),
  "movements_count" INTEGER NOT NULL DEFAULT 0,
  "imported_count" INTEGER NOT NULL DEFAULT 0,
  "ai_tables" JSONB,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "imported_at" TIMESTAMP(6),
  CONSTRAINT "bank_statements_bank_account_id_fkey"
    FOREIGN KEY ("bank_account_id") REFERENCES "bank_accounts"("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE UNIQUE INDEX IF NOT EXISTS "bank_statements_bank_account_id_file_sha256_key"
  ON "bank_statements"("bank_account_id", "file_sha256");
CREATE INDEX IF NOT EXISTS "bank_statements_bank_account_id_created_at_idx"
  ON "bank_statements"("bank_account_id", "created_at");

ALTER TABLE "bank_transactions"
  ADD COLUMN IF NOT EXISTS "bank_statement_id" INTEGER;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'bank_transactions_bank_statement_id_fkey'
  ) THEN
    ALTER TABLE "bank_transactions"
      ADD CONSTRAINT "bank_transactions_bank_statement_id_fkey"
      FOREIGN KEY ("bank_statement_id") REFERENCES "bank_statements"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID;
  END IF;
END $$;

-- Tabla pequeña (solo se escribe al importar un extracto): el índice no
-- necesita CONCURRENTLY.
CREATE INDEX IF NOT EXISTS "bank_transactions_bank_statement_id_idx"
  ON "bank_transactions"("bank_statement_id");
