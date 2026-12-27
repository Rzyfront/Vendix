-- Importador universal u6-20 (D21, ODD §4.6 y §18.4.1): por qué una fila no se
-- carga cuando su registro ya existe, y qué eligió la persona.
--
-- `matched_by`: dato que coincide (sku, barcode, document, email, code, nit o
-- name) u `other_store` cuando el cliente es de otra tienda de la organización.
-- NULL = la fila no repite nada. `existing_choice` es siempre `keep` hasta que
-- O2 deje elegir (u6-17).
--
-- DATA IMPACT:
-- Tables affected: import_staging_rows (2 columnas nuevas)
-- Expected row changes: ninguna (el DEFAULT constante no reescribe la tabla)
-- Destructive operations: ninguna
-- FK/cascade risk: ninguno
-- Idempotency: IF NOT EXISTS en cada sentencia

SET LOCAL lock_timeout = '5s';

ALTER TABLE "import_staging_rows" ADD COLUMN IF NOT EXISTS "matched_by" VARCHAR(16);
ALTER TABLE "import_staging_rows" ADD COLUMN IF NOT EXISTS "existing_choice" VARCHAR(16) NOT NULL DEFAULT 'keep';
