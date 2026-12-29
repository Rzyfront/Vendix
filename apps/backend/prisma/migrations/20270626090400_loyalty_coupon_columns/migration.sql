-- QUI-1492 · Fidelidad: el premio viaja como un cupón personal de un uso.
--
-- DATA IMPACT:
--   Tables affected: coupons (+2 columnas opcionales, sin valor por defecto).
--   Expected row changes: ninguna; los cupones actuales quedan con las dos en NULL.
--   Destructive operations: ninguna.
--   FK/cascade risk: coupons.loyalty_reward_id -> loyalty_rewards en RESTRICT.
--   Idempotency: IF NOT EXISTS y guardas por catálogo; se puede correr dos veces.
-- La llave y el CHECK entran NOT VALID; los valida el archivo siguiente.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "coupons"
  ADD COLUMN IF NOT EXISTS "loyalty_reward_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "max_units" INTEGER;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'coupons_loyalty_reward_id_fkey') THEN
    ALTER TABLE "coupons"
      ADD CONSTRAINT "coupons_loyalty_reward_id_fkey"
      FOREIGN KEY ("loyalty_reward_id") REFERENCES "loyalty_rewards"("id") ON DELETE RESTRICT ON UPDATE NO ACTION NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'coupons_max_units_check') THEN
    ALTER TABLE "coupons"
      ADD CONSTRAINT "coupons_max_units_check" CHECK ("max_units" >= 1) NOT VALID;
  END IF;
END $$;
