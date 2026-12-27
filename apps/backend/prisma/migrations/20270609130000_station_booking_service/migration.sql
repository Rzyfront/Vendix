-- QUI-1413: la estación crea y mantiene su servicio de reserva.
--
-- DATA IMPACT:
--   Tables affected: service_stations (2 columnas nuevas), service_allocations (1 columna nueva, opcional).
--   Expected row changes: 0. Sin DML: las estaciones de hoy quedan con is_bookable = false y siguen
--   igual hasta que su dueño active el servicio automático.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno. La FK a products es ON DELETE RESTRICT y nace NOT VALID.
--   Idempotency: IF NOT EXISTS y FK protegida con pg_constraint.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "is_bookable" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "booking_product_id" INTEGER;
ALTER TABLE "service_allocations" ADD COLUMN IF NOT EXISTS "station_terms" JSONB;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'service_stations_booking_product_fkey') THEN
    ALTER TABLE "service_stations" ADD CONSTRAINT "service_stations_booking_product_fkey"
      FOREIGN KEY ("store_id", "booking_product_id") REFERENCES "products"("store_id", "id")
      ON DELETE RESTRICT ON UPDATE NO ACTION NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "service_stations_store_booking_product_idx"
  ON "service_stations"("store_id", "booking_product_id");
