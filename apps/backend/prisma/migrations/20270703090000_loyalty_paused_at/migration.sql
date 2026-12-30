-- QUI-1492 · Tarjeta de fidelidad: la hora de la pausa.
--
-- DATA IMPACT:
--   Tables affected: loyalty_programs (dos columnas nuevas, vacías).
--   Expected row changes: ninguna.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno.
--   Idempotency: ADD COLUMN IF NOT EXISTS; se puede correr dos veces.
-- Una venta pagada antes de la pausa conserva su sello aunque se mida después.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "loyalty_programs"
  ADD COLUMN IF NOT EXISTS "paused_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "resumed_at" TIMESTAMPTZ(6);
