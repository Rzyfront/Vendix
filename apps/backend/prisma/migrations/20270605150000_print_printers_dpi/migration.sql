-- Resolución del cabezal de cada impresora de Vendix Print (180 o 203 puntos por
-- pulgada). NULL = automática: decide la app, como hoy.
--
-- DATA IMPACT:
--   Tables affected: print_printers (1 columna nueva, opcional).
--   Expected row changes: 0. Sin DML: las impresoras existentes quedan en NULL.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno.
--   Idempotency: IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "print_printers" ADD COLUMN IF NOT EXISTS "dpi" INTEGER;
