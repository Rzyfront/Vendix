-- Importador universal u6-21a (D21, ODD §4.2 y §18.1): qué filas trajo cada
-- tabla del archivo y cuáles se descartaron, y qué hojas ocultas son de nómina.
--
-- `row_ledger` guarda `{ received, first_row, last_row, discarded: [{ from, to,
-- reason }] }`: solo números de fila y motivos, ningún valor del archivo.
-- NULL = tabla analizada antes de esta migración. `is_payroll` marca la hoja
-- oculta con encabezados de empleados o de nómina: descargar el original exige
-- ese permiso (§18.2).
--
-- DATA IMPACT:
-- Tables affected: import_tables (2 columnas nuevas)
-- Expected row changes: ninguna (el DEFAULT constante no reescribe la tabla)
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno
-- Idempotency: IF NOT EXISTS en cada sentencia

SET LOCAL lock_timeout = '5s';

ALTER TABLE "import_tables" ADD COLUMN IF NOT EXISTS "is_payroll" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "import_tables" ADD COLUMN IF NOT EXISTS "row_ledger" JSONB;
