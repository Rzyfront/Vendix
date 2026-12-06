-- Migration (EXO-T0): cómo se mide el tope de cuantías menores de la exógena
--
-- DATA IMPACT:
--   Tablas:        exogenous_configs (columna nueva `minor_amount_basis`).
--   Sentencias:    solo aditivas. Un enum nuevo, un valor nuevo en
--                  exogenous_config_action_enum y una columna NOT NULL con
--                  DEFAULT 'total_tercero'. Sin UPDATE, sin DELETE, sin DROP.
--   Filas:         las configuraciones existentes toman el valor por defecto
--                  'total_tercero' a través del DEFAULT de la columna.
--   Reversible:    SÍ. La columna se puede ignorar; el valor 'por_columna'
--                  reproduce el comportamiento anterior.
--   Idempotente:   SÍ (IF NOT EXISTS en tipo, valor y columna).
--   FK/cascade:    ninguna.
--   Approval:      decisión de Rafael del 2026-12-04: por defecto el tope se
--                  mide sobre el total del tercero, configurable por columna.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'exogenous_minor_amount_basis_enum') THEN
    CREATE TYPE "exogenous_minor_amount_basis_enum" AS ENUM ('total_tercero', 'por_columna');
  END IF;
END $$;

ALTER TYPE "exogenous_config_action_enum" ADD VALUE IF NOT EXISTS 'UPDATE_MINOR_AMOUNT_BASIS';

ALTER TABLE "exogenous_configs"
  ADD COLUMN IF NOT EXISTS "minor_amount_basis" "exogenous_minor_amount_basis_enum" NOT NULL DEFAULT 'total_tercero';
