-- DATA IMPACT:
-- Tables affected:
--   production_sessions    (CREATE TABLE, sin filas)
--   production_orders      (ADD COLUMN production_session_id, nullable, sin mutar filas)
--   inventory_transactions (ADD COLUMN production_session_id, production_plant_id,
--                           production_business_date, nullable, sin mutar filas)
--   manufacturing_plants   (ADD COLUMN is_default BOOLEAN NOT NULL DEFAULT false;
--                           el DEFAULT constante no reescribe filas en PG >= 11)
--   production_sessions    (plant_id nullable, en la tabla nueva)
-- Expected row changes: ninguna. No hay INSERT, UPDATE ni DELETE.
-- Destructive operations: NINGUNA. Sin DROP, sin TRUNCATE, sin CASCADE, sin backfill.
-- FK/cascade risk: las FK nuevas hacia production_sessions usan ON DELETE SET NULL
--   (borrar una sesion nunca arrastra ordenes ni movimientos); las FK nuevas hacia
--   manufacturing_plants tambien usan SET NULL (las plantas nunca se borran). Las FK de la tabla
--   nueva hacia stores/users usan RESTRICT. Ninguna FK preexistente se toca.
-- Idempotency: cada paso esta guardado (pg_type, IF NOT EXISTS, pg_constraint).
-- Approval: encargo prod-sesion-dia (migracion aditiva pedida explicitamente).
--
-- POR QUE
-- La "producción del día" vivía solo en el cliente: el contador se perdía al
-- cambiar de módulo y ningún consumo quedaba atribuido a una jornada. Esta
-- migración crea la sesión de producción (tienda + usuario + día de negocio),
-- espejo de kds_sessions, y ata a ella las órdenes que inicia y los movimientos
-- de inventario que consume. El listado de insumos de la sesión es una consulta
-- sobre inventory_transactions: sin tabla hija, sin duplicar cantidad ni costo.
--
-- PLANTA POR DEFECTO (como las estaciones del KDS): cada producto se produce en
-- su planta (products.production_plant_id) o, sin ella, en la planta por
-- defecto de la tienda (manufacturing_plants.is_default, una sola por tienda).
-- La sesion queda ligada a una planta, y el consumo de un pedido programado sin
-- sesion abierta de su planta guarda planta + dia de negocio para que la
-- primera sesion de ese dia en esa planta lo reclame. No hay backfill: sin
-- planta marcada, la activa de menor id sigue haciendo de planta por defecto.

-- 1) Enum de estado
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'production_session_status_enum') THEN
    CREATE TYPE "production_session_status_enum" AS ENUM ('open', 'closed');
  END IF;
END $$;

-- 2) Tabla de sesiones
CREATE TABLE IF NOT EXISTS "production_sessions" (
  "id"            SERIAL                           NOT NULL,
  "store_id"      INTEGER                          NOT NULL,
  "user_id"       INTEGER                          NOT NULL,
  "business_date" DATE                             NOT NULL,
  "status"        "production_session_status_enum" NOT NULL DEFAULT 'open',
  "started_at"    TIMESTAMP(6)                     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ended_at"      TIMESTAMP(6),
  "closed_by"     INTEGER,
  "closing_notes" TEXT,
  "summary"       JSONB,
  "created_at"    TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
  "updated_at"    TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "production_sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "production_sessions_store_id_status_idx"
  ON "production_sessions"("store_id", "status");
CREATE INDEX IF NOT EXISTS "production_sessions_store_id_business_date_idx"
  ON "production_sessions"("store_id", "business_date");
CREATE INDEX IF NOT EXISTS "production_sessions_user_id_status_idx"
  ON "production_sessions"("user_id", "status");

-- Una sola sesión ABIERTA por (tienda, usuario). Garantía real en la DB: dos
-- clics concurrentes en "Iniciar" pasarían ambos el chequeo de aplicación.
-- Prisma no sabe expresar índices parciales: vive solo aquí.
CREATE UNIQUE INDEX IF NOT EXISTS "production_sessions_one_open_per_user"
  ON "production_sessions"("store_id", "user_id") WHERE "status" = 'open';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'production_sessions_store_id_fkey') THEN
    ALTER TABLE "production_sessions" ADD CONSTRAINT "production_sessions_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'production_sessions_user_id_fkey') THEN
    ALTER TABLE "production_sessions" ADD CONSTRAINT "production_sessions_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "users"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'production_sessions_closed_by_fkey') THEN
    ALTER TABLE "production_sessions" ADD CONSTRAINT "production_sessions_closed_by_fkey"
      FOREIGN KEY ("closed_by") REFERENCES "users"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- 3) Orden de producción -> sesión con la que se inició
ALTER TABLE "production_orders" ADD COLUMN IF NOT EXISTS "production_session_id" INTEGER;
CREATE INDEX IF NOT EXISTS "production_orders_production_session_id_idx"
  ON "production_orders"("production_session_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'production_orders_production_session_id_fkey') THEN
    ALTER TABLE "production_orders" ADD CONSTRAINT "production_orders_production_session_id_fkey"
      FOREIGN KEY ("production_session_id") REFERENCES "production_sessions"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

-- 4) Movimiento de inventario -> sesión que lo consumió (espejo de kds_session_id)
ALTER TABLE "inventory_transactions" ADD COLUMN IF NOT EXISTS "production_session_id" INTEGER;
CREATE INDEX IF NOT EXISTS "inventory_transactions_production_session_id_idx"
  ON "inventory_transactions"("production_session_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'inventory_transactions_production_session_id_fkey') THEN
    ALTER TABLE "inventory_transactions" ADD CONSTRAINT "inventory_transactions_production_session_id_fkey"
      FOREIGN KEY ("production_session_id") REFERENCES "production_sessions"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

-- 5) Planta por defecto: una sola por tienda (indice unico PARCIAL, Prisma no
--    lo expresa; vive solo aqui).
ALTER TABLE "manufacturing_plants" ADD COLUMN IF NOT EXISTS "is_default" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS "manufacturing_plants_one_default_per_store"
  ON "manufacturing_plants"("store_id") WHERE "is_default";

-- 6) Sesion -> planta en la que produce el operador
ALTER TABLE "production_sessions" ADD COLUMN IF NOT EXISTS "plant_id" INTEGER;
CREATE INDEX IF NOT EXISTS "production_sessions_plant_id_business_date_status_idx"
  ON "production_sessions"("plant_id", "business_date", "status");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'production_sessions_plant_id_fkey') THEN
    ALTER TABLE "production_sessions" ADD CONSTRAINT "production_sessions_plant_id_fkey"
      FOREIGN KEY ("plant_id") REFERENCES "manufacturing_plants"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

-- 7) Consumo de pedido programado pendiente de atribuir (sin sesion abierta de
--    su planta): planta + dia de negocio.
ALTER TABLE "inventory_transactions" ADD COLUMN IF NOT EXISTS "production_plant_id" INTEGER;
ALTER TABLE "inventory_transactions" ADD COLUMN IF NOT EXISTS "production_business_date" DATE;
CREATE INDEX IF NOT EXISTS "inventory_transactions_production_plant_date_idx"
  ON "inventory_transactions"("production_plant_id", "production_business_date");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'inventory_transactions_production_plant_id_fkey') THEN
    ALTER TABLE "inventory_transactions" ADD CONSTRAINT "inventory_transactions_production_plant_id_fkey"
      FOREIGN KEY ("production_plant_id") REFERENCES "manufacturing_plants"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;
