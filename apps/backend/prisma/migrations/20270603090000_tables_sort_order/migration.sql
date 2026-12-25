-- QUI-1386: orden guardado de las mesas dentro de su zona («Reordenar mesas»).
--
-- DATA IMPACT:
--   Tables affected: tables (solo una columna nueva, opcional y sin valor por
--   defecto: no se reescribe ninguna fila; sin valor manda el número).
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno.
--   Idempotency: ADD COLUMN IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "tables" ADD COLUMN IF NOT EXISTS "sort_order" INTEGER;
