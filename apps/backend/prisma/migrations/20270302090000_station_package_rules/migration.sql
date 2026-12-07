-- Paquete estaciones: reglas nuevas por estación, copia en la atención y plantilla por tipo.
-- DATA IMPACT: none. Solo columnas nuevas con DEFAULT que conserva el comportamiento previo
-- y una tabla nueva vacía. No modifica ni borra filas existentes.

ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "cancel_retention_mode" VARCHAR(16) NOT NULL DEFAULT 'all';
ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "cancel_retention_value" DECIMAL(12,2);
ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "deposit_amount_mode" VARCHAR(16) NOT NULL DEFAULT 'fixed';
ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "deposit_percent" DECIMAL(5,2);
ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "accumulates_consumption" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "pricing_mode" VARCHAR(16) NOT NULL DEFAULT 'time';
ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "booking_only" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "inherits_type_rules" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "service_sessions" ADD COLUMN IF NOT EXISTS "accumulates_consumption" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "service_sessions" ADD COLUMN IF NOT EXISTS "rental_flat" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "service_station_type_rules" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "station_type" VARCHAR(32) NOT NULL,
    "rules" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "service_station_type_rules_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "service_station_type_rules_store_type_key" ON "service_station_type_rules"("store_id", "station_type");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'service_station_type_rules_store_fkey') THEN
    ALTER TABLE "service_station_type_rules" ADD CONSTRAINT "service_station_type_rules_store_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
