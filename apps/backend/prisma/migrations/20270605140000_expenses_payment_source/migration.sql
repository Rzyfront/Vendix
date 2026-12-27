-- QUI-1423: al marcar un gasto como pagado se guarda de dónde salió el dinero
-- (caja, banco u otro medio) y, si fue de un banco, de qué cuenta.
--
-- DATA IMPACT:
--   Tables affected: expenses (2 columnas nuevas, opcionales).
--   Expected row changes: 0. Sin DML: los gastos ya pagados quedan en NULL y se
--   leen igual que hoy.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno. La FK a bank_accounts es ON DELETE RESTRICT y nace NOT VALID.
--   Idempotency: IF NOT EXISTS y FK protegida con pg_constraint.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "payment_source" VARCHAR(20);
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "bank_account_id" INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expenses_bank_account_id_fkey') THEN
    ALTER TABLE "expenses" ADD CONSTRAINT "expenses_bank_account_id_fkey"
      FOREIGN KEY ("bank_account_id") REFERENCES "bank_accounts"("id") ON DELETE RESTRICT ON UPDATE NO ACTION NOT VALID;
  END IF;
END $$;
