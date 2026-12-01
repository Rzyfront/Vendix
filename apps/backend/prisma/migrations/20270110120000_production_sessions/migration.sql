-- DATA IMPACT:
-- Tables affected:
--   production_sessions    (CREATE TABLE, sin filas)
--   production_orders      (ADD COLUMN production_session_id, nullable, sin mutar filas)
--   inventory_transactions (ADD COLUMN production_session_id, nullable, sin mutar filas)
-- Expected row changes: ninguna. No hay INSERT, UPDATE ni DELETE.
-- Destructive operations: NINGUNA. Sin DROP, sin TRUNCATE, sin CASCADE, sin backfill.
-- FK/cascade risk: las FK nuevas hacia production_sessions usan ON DELETE SET NULL
--   (borrar una sesion nunca arrastra ordenes ni movimientos). Las FK de la tabla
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
