-- QUI-1492 · Fidelidad: enlaces con las órdenes, solos en su archivo.
--
-- DATA IMPACT:
--   Tables affected: loyalty_card_orders y loyalty_rewards (nuevas y vacías); orders solo es referida.
--   Expected row changes: ninguna.
--   Destructive operations: ninguna.
--   FK/cascade risk: RESTRICT.
--   Idempotency: IF NOT EXISTS y guardas por catálogo; se puede correr dos veces.
-- lock-audit-ok: las tablas que apuntan nacen vacías; validar no recorre filas y el candado dura un instante.

SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_card_orders_order_id_fkey') THEN
    ALTER TABLE "loyalty_card_orders"
      ADD CONSTRAINT "loyalty_card_orders_order_id_fkey"
      FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_rewards_order_id_fkey') THEN
    ALTER TABLE "loyalty_rewards"
      ADD CONSTRAINT "loyalty_rewards_order_id_fkey"
      FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
