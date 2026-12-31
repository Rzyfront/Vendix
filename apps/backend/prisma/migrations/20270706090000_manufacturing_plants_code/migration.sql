-- QUI-1532: código corto de cada planta de producción, como el de las
-- estaciones del KDS. Opcional: las plantas existentes quedan sin código.
--
-- DATA IMPACT:
-- Tables affected: manufacturing_plants (one new nullable column + unique index).
-- Expected row changes: 0 (no UPDATE, no INSERT, no DELETE).
-- Destructive operations: none.
-- FK/cascade risk: none.
-- Idempotency: ADD COLUMN IF NOT EXISTS, CREATE UNIQUE INDEX IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "manufacturing_plants" ADD COLUMN IF NOT EXISTS "code" VARCHAR(20);

CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_plants_store_id_code_key"
  ON "manufacturing_plants"("store_id", "code");
