-- QUI-1492 — Lo que se confirmó en una campaña por la tarjeta: personas y costo de los premios.
--
-- DATA IMPACT:
--   Tables affected: crm_campaigns (dos columnas nuevas, vacías).
--   Expected row changes: none.
--   Destructive operations: none.
--   FK/cascade risk: none.
--   Idempotency: ADD COLUMN IF NOT EXISTS.
--   Approval: corrección 2 del PR #2459 (el costo de los premios se controla al salir).

SET LOCAL lock_timeout = '5s';

ALTER TABLE "crm_campaigns"
  ADD COLUMN IF NOT EXISTS "confirmed_recipients" INTEGER,
  ADD COLUMN IF NOT EXISTS "confirmed_prize_cost" DECIMAL(14, 2);
