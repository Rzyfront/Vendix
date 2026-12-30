-- QUI-1522: interruptor del plan «Validación automática de pagos con IA».
--
-- DATA IMPACT:
--   Tables affected: subscription_plans (1 columna NUEVA:
--     auto_payment_validation_enabled BOOLEAN NOT NULL DEFAULT FALSE).
--   Expected row changes: 0. No DML. Sin backfill: queda apagado en TODOS los
--     planes y el superadmin lo enciende en los que la incluyan.
--   Behavior: las tiendas que ya tenían la validación automática quedan en
--     pausa (conservan sus ajustes) hasta que su plan tenga el interruptor.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: ninguna (no crea ni cambia FKs).
--   Locks: ADD COLUMN con default constante (solo metadatos) bajo lock_timeout.
--   Idempotency: IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "auto_payment_validation_enabled" BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN "subscription_plans"."auto_payment_validation_enabled" IS
  'QUI-1522: true = the stores of the plan may use the automatic payment validation (it always works with AI); false = only the score and recommendation, a person validates. Default FALSE on every plan.';
