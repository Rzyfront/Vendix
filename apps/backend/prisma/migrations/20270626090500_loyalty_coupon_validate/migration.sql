-- QUI-1492 · Fidelidad: valida la llave y el CHECK de cupones sin frenar las ventas.
--
-- DATA IMPACT:
--   Tables affected: coupons (solo lectura).
--   Expected row changes: ninguna.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno nuevo.
--   Idempotency: IF NOT EXISTS y guardas por catálogo; se puede correr dos veces.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "coupons" VALIDATE CONSTRAINT "coupons_loyalty_reward_id_fkey";
ALTER TABLE "coupons" VALIDATE CONSTRAINT "coupons_max_units_check";
