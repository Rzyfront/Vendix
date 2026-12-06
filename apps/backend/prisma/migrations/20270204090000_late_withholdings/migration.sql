-- R9 · DT-76 — Retención tardía en compras.
--
-- DATA IMPACT:
-- Tables affected: late_withholdings (new), withholding_calculations (+ purchase_order_id),
--                  purchase_order_payments (+ withholding_amount)
-- Expected row changes: none (new table; new columns are NULL / default 0)
-- Destructive operations: none
-- FK/cascade risk: none (new FKs are RESTRICT / SET NULL; no CASCADE)
-- Idempotency: guarded by IF NOT EXISTS / pg_type / pg_constraint checks
-- Approval: additive schema only, no row mutation

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'late_withholding_status_enum') THEN
    CREATE TYPE "late_withholding_status_enum" AS ENUM ('pending', 'applied', 'deferred', 'absorbed', 'not_applicable');
  END IF;
END $$;

ALTER TABLE "purchase_order_payments"
  ADD COLUMN IF NOT EXISTS "withholding_amount" DECIMAL(12,2) NOT NULL DEFAULT 0;

ALTER TABLE "withholding_calculations"
  ADD COLUMN IF NOT EXISTS "purchase_order_id" INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS "withholding_calculations_purchase_order_id_concept_id_key"
  ON "withholding_calculations"("purchase_order_id", "concept_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'withholding_calculations_purchase_order_id_fkey') THEN
    ALTER TABLE "withholding_calculations"
      ADD CONSTRAINT "withholding_calculations_purchase_order_id_fkey"
      FOREIGN KEY ("purchase_order_id") REFERENCES "purchase_orders"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "late_withholdings" (
  "id" SERIAL NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "store_id" INTEGER,
  "accounting_entity_id" INTEGER,
  "purchase_order_id" INTEGER NOT NULL,
  "supplier_id" INTEGER NOT NULL,
  "invoice_id" INTEGER,
  "year" INTEGER NOT NULL,
  "base_amount" DECIMAL(12,2) NOT NULL,
  "iva_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "reason" VARCHAR(40) NOT NULL,
  "status" "late_withholding_status_enum" NOT NULL DEFAULT 'pending',
  "withholding_amount" DECIMAL(12,2),
  "applied_payment_id" INTEGER,
  "resolution_note" TEXT,
  "resolved_by_user_id" INTEGER,
  "resolved_at" TIMESTAMP(6),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "late_withholdings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "late_withholdings_purchase_order_id_key"
  ON "late_withholdings"("purchase_order_id");
CREATE INDEX IF NOT EXISTS "late_withholdings_organization_id_status_idx"
  ON "late_withholdings"("organization_id", "status");
CREATE INDEX IF NOT EXISTS "late_withholdings_organization_id_supplier_id_status_idx"
  ON "late_withholdings"("organization_id", "supplier_id", "status");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'late_withholdings_organization_id_fkey') THEN
    ALTER TABLE "late_withholdings" ADD CONSTRAINT "late_withholdings_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'late_withholdings_purchase_order_id_fkey') THEN
    ALTER TABLE "late_withholdings" ADD CONSTRAINT "late_withholdings_purchase_order_id_fkey"
      FOREIGN KEY ("purchase_order_id") REFERENCES "purchase_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'late_withholdings_supplier_id_fkey') THEN
    ALTER TABLE "late_withholdings" ADD CONSTRAINT "late_withholdings_supplier_id_fkey"
      FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'late_withholdings_applied_payment_id_fkey') THEN
    ALTER TABLE "late_withholdings" ADD CONSTRAINT "late_withholdings_applied_payment_id_fkey"
      FOREIGN KEY ("applied_payment_id") REFERENCES "purchase_order_payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
