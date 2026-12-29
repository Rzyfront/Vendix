-- QUI-1492 · Fidelidad: el premio en saldo a favor apunta a su movimiento.
--
-- DATA IMPACT:
--   Tables affected: loyalty_rewards (nueva y vacía); wallet_transactions solo es referida.
--   Expected row changes: ninguna.
--   Destructive operations: ninguna.
--   FK/cascade risk: RESTRICT.
--   Idempotency: IF NOT EXISTS y guardas por catálogo; se puede correr dos veces.

SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_rewards_wallet_transaction_id_fkey') THEN
    ALTER TABLE "loyalty_rewards"
      ADD CONSTRAINT "loyalty_rewards_wallet_transaction_id_fkey"
      FOREIGN KEY ("wallet_transaction_id") REFERENCES "wallet_transactions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
