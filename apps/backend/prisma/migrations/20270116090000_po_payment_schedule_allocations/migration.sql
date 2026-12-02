-- DATA IMPACT:
-- Tables affected:
--   purchase_order_payment_schedules (ADD COLUMN paid_amount NUMERIC(12,2)
--                                     NOT NULL DEFAULT 0; ADD COLUMN
--                                     ap_payment_schedule_id INTEGER NULL +
--                                     UNIQUE index + FK ON DELETE SET NULL)
--   ap_payment_schedules             (ADD COLUMN paid_amount NUMERIC(12,2)
--                                     NOT NULL DEFAULT 0)
--   purchase_order_payment_allocations (CREATE TABLE, no rows)
-- Expected row changes: none. Existing rows only receive the column defaults
--   (paid_amount = 0, ap_payment_schedule_id = NULL). No backfill: a cuota
--   already 'paid' before QUI-714 stays 'paid' (the code treats 'paid' as
--   settled whatever its paid_amount), and pre-QUI-714 materialized cuotas get
--   linked to their CxP cuota lazily, at their next payment.
-- Destructive operations: NONE. No DROP, no TRUNCATE, no CASCADE, no DELETE,
--   no UPDATE.
-- FK/cascade risk: the two FKs of purchase_order_payment_allocations are
--   ON DELETE RESTRICT (money trail). The new FK
--   purchase_order_payment_schedules.ap_payment_schedule_id ->
--   ap_payment_schedules is ON DELETE SET NULL (only drops the link). No
--   existing FK is touched.
-- Idempotency: ADD COLUMN IF NOT EXISTS, CREATE TABLE/INDEX IF NOT EXISTS and
--   FKs guarded by pg_constraint; a re-run is a no-op.
-- Approval: QUI-714 (Rafael, 2026-12-01: D1-b oldest cuotas first, D2-b
--   overflow to the next cuota, D3-b sync the CxP cuota).
--
-- WHY
-- A PO paid on installments could only mark a whole cuota as paid, whatever
-- the amount, and a payment without a cuota left every cuota pending. The
-- allocation table records which cuotas each payment covered and how much;
-- paid_amount on both calendars (PO and CxP) carries partial payments.

-- 1) Columns
ALTER TABLE "purchase_order_payment_schedules"
  ADD COLUMN IF NOT EXISTS "paid_amount" DECIMAL(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE "purchase_order_payment_schedules"
  ADD COLUMN IF NOT EXISTS "ap_payment_schedule_id" INTEGER;
ALTER TABLE "ap_payment_schedules"
  ADD COLUMN IF NOT EXISTS "paid_amount" DECIMAL(12,2) NOT NULL DEFAULT 0.00;

-- 2) One PO cuota <-> one CxP cuota
CREATE UNIQUE INDEX IF NOT EXISTS "purchase_order_payment_schedules_ap_payment_schedule_id_key"
  ON "purchase_order_payment_schedules"("ap_payment_schedule_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'purchase_order_payment_schedules_ap_payment_schedule_id_fkey'
  ) THEN
    ALTER TABLE "purchase_order_payment_schedules"
      ADD CONSTRAINT "purchase_order_payment_schedules_ap_payment_schedule_id_fkey"
      FOREIGN KEY ("ap_payment_schedule_id") REFERENCES "ap_payment_schedules"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- 3) Payment <-> cuota allocations
CREATE TABLE IF NOT EXISTS "purchase_order_payment_allocations" (
  "id"                        SERIAL        NOT NULL,
  "purchase_order_payment_id" INTEGER       NOT NULL,
  "payment_schedule_id"       INTEGER       NOT NULL,
  "amount"                    DECIMAL(12,2) NOT NULL,
  "created_at"                TIMESTAMP(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "purchase_order_payment_allocations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "po_payment_allocations_payment_schedule_key"
  ON "purchase_order_payment_allocations"("purchase_order_payment_id", "payment_schedule_id");
CREATE INDEX IF NOT EXISTS "purchase_order_payment_allocations_payment_schedule_id_idx"
  ON "purchase_order_payment_allocations"("payment_schedule_id");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'po_payment_allocations_payment_id_fkey'
  ) THEN
    ALTER TABLE "purchase_order_payment_allocations"
      ADD CONSTRAINT "po_payment_allocations_payment_id_fkey"
      FOREIGN KEY ("purchase_order_payment_id") REFERENCES "purchase_order_payments"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'purchase_order_payment_allocations_payment_schedule_id_fkey'
  ) THEN
    ALTER TABLE "purchase_order_payment_allocations"
      ADD CONSTRAINT "purchase_order_payment_allocations_payment_schedule_id_fkey"
      FOREIGN KEY ("payment_schedule_id") REFERENCES "purchase_order_payment_schedules"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
