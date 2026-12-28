-- QUI-1447: avance del paso a paso «Conectar mi banco», para seguir después o desde otro equipo.
--
-- DATA IMPACT:
--   Tables affected: payment_assistant_settings (1 columna nueva, opcional).
--   Expected row changes: 0. Sin DML: las tiendas ya conectadas siguen igual.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno.
--   Idempotency: IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "payment_assistant_settings" ADD COLUMN IF NOT EXISTS "connection_guide" JSONB;
