-- QUI-1195: el anticipo de estación guarda la cuenta bancaria de destino cuando se recibe por transferencia.
-- DATA IMPACT: none. Solo agrega la columna nullable `service_deposits.bank_account_id`, su índice y su FK
-- (ON DELETE RESTRICT, misma regla que `payments.bank_account_id`). No modifica ni borra filas existentes:
-- los anticipos ya recibidos quedan con NULL.

ALTER TABLE "service_deposits" ADD COLUMN IF NOT EXISTS "bank_account_id" INTEGER;

CREATE INDEX IF NOT EXISTS "service_deposits_bank_account_id_idx" ON "service_deposits"("bank_account_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'service_deposits_bank_account_id_fkey') THEN
    ALTER TABLE "service_deposits"
      ADD CONSTRAINT "service_deposits_bank_account_id_fkey"
      FOREIGN KEY ("bank_account_id") REFERENCES "bank_accounts"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END
$$;
