-- Importador universal u6-26 (D21/R6, ODD §4.6 y §13.4): página en curso de una
-- tabla cuyo escritor confirma por su cuenta (productos, clientes, proveedores).
--
-- El runner la guarda antes de escribir la página y la quita en su commit. Si
-- el servidor se cae en medio, «Continuar» reconoce con ella lo que ya se había
-- creado. Solo lleva el cursor, la hora y los ids de las filas; ningún valor.
-- NULL = no hay ninguna página a medias.
--
-- DATA IMPACT:
-- Tables affected: import_tables (1 columna nueva, sin DEFAULT)
-- Expected row changes: ninguna
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno
-- Idempotency: IF NOT EXISTS

SET LOCAL lock_timeout = '5s';

ALTER TABLE "import_tables" ADD COLUMN IF NOT EXISTS "page_mark" JSONB;
