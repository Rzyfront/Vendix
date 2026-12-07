-- QUI-1113 (FQ8) · Cartera: registro de gestiones de cobro (Ley 2300 de 2023).
--
-- DATA IMPACT:
--   Tables affected: 1 tabla NUEVA (ar_collection_activities). Sin filas
--   iniciales: no inserta, actualiza ni borra datos existentes.
--   Expected row changes: 0 INSERT, 0 UPDATE, 0 DELETE.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   Columnas de tablas existentes: ninguna se agrega ni se modifica.
--   FK/cascade risk: FKs RESTRICT hacia accounts_receivable y users. Ninguna
--   CASCADE.
--   Idempotency: CREATE TABLE/INDEX IF NOT EXISTS y FKs guardadas por
--   pg_constraint. Aplicarla dos veces no falla.

CREATE TABLE IF NOT EXISTS "ar_collection_activities" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "accounts_receivable_id" INTEGER NOT NULL,
    "channel" VARCHAR(20) NOT NULL,
    "direction" VARCHAR(10) NOT NULL DEFAULT 'outbound',
    "result" VARCHAR(30) NOT NULL,
    "notes" TEXT,
    "promise_date" DATE,
    "promise_amount" DECIMAL(12,2),
    "contacted_at" TIMESTAMP(6) NOT NULL,
    "outside_legal_window" BOOLEAN NOT NULL DEFAULT false,
    "legal_window_reason" VARCHAR(40),
    "created_by_user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_collection_activities_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ar_collection_activities_store_id_contacted_at_idx"
  ON "ar_collection_activities"("store_id", "contacted_at");
CREATE INDEX IF NOT EXISTS "ar_collection_activities_accounts_receivable_id_contacted_at_idx"
  ON "ar_collection_activities"("accounts_receivable_id", "contacted_at");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ar_collection_activities_accounts_receivable_id_fkey'
  ) THEN
    ALTER TABLE "ar_collection_activities"
      ADD CONSTRAINT "ar_collection_activities_accounts_receivable_id_fkey"
      FOREIGN KEY ("accounts_receivable_id") REFERENCES "accounts_receivable"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ar_collection_activities_created_by_user_id_fkey'
  ) THEN
    ALTER TABLE "ar_collection_activities"
      ADD CONSTRAINT "ar_collection_activities_created_by_user_id_fkey"
      FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
