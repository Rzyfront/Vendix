-- Vendix Factura API post-piloto F4: webhooks de estado para el aliado.
-- Tablas nuevas `api_webhook_subscriptions` (URL + eventos + secreto de firma
-- CIFRADO, por comercio y ambiente) y `api_webhook_deliveries` (cola de entrega
-- con reintentos y registro de intentos; único por suscripción + event_id).
--
-- DATA IMPACT:
-- Tables affected: api_webhook_subscriptions (NUEVA), api_webhook_deliveries (NUEVA).
-- Expected row changes: +0 (solo esquema; ninguna fila existente se lee ni se muta).
-- Destructive operations: none (sin DROP / TRUNCATE / UPDATE / DELETE).
-- FK/cascade risk: FKs nuevas hacia organizations / stores y entre las dos
--   tablas nuevas, todas ON DELETE RESTRICT; ningún CASCADE.
-- Idempotency: CREATE TABLE/INDEX IF NOT EXISTS, FKs guardadas por pg_constraint.
--   Reutiliza el enum existente api_key_environment_enum (no crea tipos).
-- Skill: vendix-prisma-migrations.

-- CreateTable
CREATE TABLE IF NOT EXISTS "api_webhook_subscriptions" (
    "id" SERIAL NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "environment" "api_key_environment_enum" NOT NULL DEFAULT 'live',
    "url" VARCHAR(500) NOT NULL,
    "secret_enc" TEXT NOT NULL,
    "secret_hint" VARCHAR(8) NOT NULL,
    "event_types" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "description" VARCHAR(200),
    "created_by_api_key_id" INTEGER,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMP(6),

    CONSTRAINT "api_webhook_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "api_webhook_deliveries" (
    "id" BIGSERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "subscription_id" INTEGER NOT NULL,
    "event_id" VARCHAR(64) NOT NULL,
    "event_type" VARCHAR(60) NOT NULL,
    "payload" JSONB NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "status_code" INTEGER,
    "last_error" TEXT,
    "next_attempt_at" TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP,
    "locked_until" TIMESTAMP(6),
    "last_attempt_at" TIMESTAMP(6),
    "delivered_at" TIMESTAMP(6),
    "attempt_log" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "api_webhook_subscriptions_store_id_environment_is_active_idx" ON "api_webhook_subscriptions"("store_id", "environment", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "api_webhook_deliveries_subscription_id_event_id_key" ON "api_webhook_deliveries"("subscription_id", "event_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "api_webhook_deliveries_store_id_created_at_idx" ON "api_webhook_deliveries"("store_id", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "api_webhook_deliveries_status_next_attempt_at_idx" ON "api_webhook_deliveries"("status", "next_attempt_at");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'api_webhook_subscriptions_organization_id_fkey') THEN
    ALTER TABLE "api_webhook_subscriptions" ADD CONSTRAINT "api_webhook_subscriptions_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'api_webhook_subscriptions_store_id_fkey') THEN
    ALTER TABLE "api_webhook_subscriptions" ADD CONSTRAINT "api_webhook_subscriptions_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'api_webhook_deliveries_store_id_fkey') THEN
    ALTER TABLE "api_webhook_deliveries" ADD CONSTRAINT "api_webhook_deliveries_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'api_webhook_deliveries_subscription_id_fkey') THEN
    ALTER TABLE "api_webhook_deliveries" ADD CONSTRAINT "api_webhook_deliveries_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "api_webhook_subscriptions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
