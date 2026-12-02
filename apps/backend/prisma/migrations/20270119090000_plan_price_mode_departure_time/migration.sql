-- Planes de servicio: modo de cobro del paquete y hora de salida de las salidas fijas.
--
-- `products.plan_price_mode`: per_group = precio único del paquete completo,
-- per_person = precio base por persona. Reemplaza los tramos de precio por grupo.
-- `service_plan_departures.departure_time`: hora de salida (HH:mm) de una salida
-- fija de un paquete por horas.
--
-- DATA IMPACT:
--   - products: columna nueva `plan_price_mode plan_price_mode_enum NOT NULL DEFAULT 'per_group'`.
--     Las filas existentes toman el DEFAULT (el valor se aplica al añadir la columna, sin UPDATE).
--   - service_plan_departures: columna nueva `departure_time VARCHAR(5) NULL`; filas existentes en NULL.
--   - service_plan_pax_prices NO se toca (queda sin uso, no se borra).
--   - Sin backfill, sin UPDATE/DELETE, sin cambios de FK.
-- Destructive operations: none
-- Idempotency: DO $$ guarded CREATE TYPE, ADD COLUMN IF NOT EXISTS

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'plan_price_mode_enum') THEN
    CREATE TYPE "plan_price_mode_enum" AS ENUM ('per_group', 'per_person');
  END IF;
END $$;

ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "plan_price_mode" "plan_price_mode_enum" NOT NULL DEFAULT 'per_group';

ALTER TABLE "service_plan_departures" ADD COLUMN IF NOT EXISTS "departure_time" VARCHAR(5);
