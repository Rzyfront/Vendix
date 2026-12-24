-- QUI-1379 — destinatarios que la tienda elige para un aviso (personal, correos
-- y números de WhatsApp, con confirmación y baja) y el outbox de sus envíos. El
-- primer aviso que los usa es «Enviar cada cierre» (cierre de caja).
--
-- DATA IMPACT:
--   Tables affected: notice_recipients (NEW, vacía) y
--     notice_recipient_deliveries (NEW, vacía). Ninguna tabla existente cambia.
--   Expected row changes: 0. Sin DML (no INSERT/UPDATE/DELETE).
--   Destructive operations: none. Sin DROP ni TRUNCATE.
--   FK/cascade risk: store_id -> stores ON DELETE RESTRICT. user_id -> users ON
--     DELETE SET NULL. recipient_id -> notice_recipients ON DELETE SET NULL. Sin
--     CASCADE. Las FKs nacen sobre tablas vacías: no recorren filas.
--   Idempotency: CREATE TYPE guardado con pg_type, CREATE TABLE/INDEX IF NOT
--     EXISTS y FKs guardadas con pg_constraint. Correrla dos veces no hace nada.
-- Skill: vendix-prisma-migrations.

SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'notice_recipient_status_enum') THEN
    CREATE TYPE "notice_recipient_status_enum" AS ENUM ('pending', 'active', 'opted_out', 'removed');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "notice_recipients" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "flow_key" VARCHAR(100) NOT NULL,
    "channel" "template_channel_enum" NOT NULL,
    "address" VARCHAR(191) NOT NULL,
    "user_id" INTEGER,
    "name" VARCHAR(120),
    "filters" JSONB NOT NULL DEFAULT '{}',
    "status" "notice_recipient_status_enum" NOT NULL DEFAULT 'pending',
    "confirmation_sent_at" TIMESTAMP(6),
    "confirmation_count" INTEGER NOT NULL DEFAULT 0,
    "confirmation_error" TEXT,
    "confirmation_message_id" VARCHAR(191),
    "confirmed_at" TIMESTAMP(6),
    "opted_out_at" TIMESTAMP(6),
    "created_by_user_id" INTEGER,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notice_recipients_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "notice_recipient_deliveries" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "recipient_id" INTEGER,
    "flow_key" VARCHAR(100) NOT NULL,
    "source_id" INTEGER NOT NULL,
    "channel" "template_channel_enum" NOT NULL,
    "dedupe_key" VARCHAR(191) NOT NULL,
    "address" VARCHAR(191) NOT NULL,
    "status" "notification_delivery_status_enum" NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMP(6),
    "delivered_at" TIMESTAMP(6),
    "provider_message_id" VARCHAR(191),
    "error" TEXT,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "requested_by_user_id" INTEGER,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notice_recipient_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "notice_recipients_store_id_flow_key_channel_address_key"
    ON "notice_recipients"("store_id", "flow_key", "channel", "address");

CREATE INDEX IF NOT EXISTS "notice_recipients_user_id_idx"
    ON "notice_recipients"("user_id");

CREATE INDEX IF NOT EXISTS "notice_recipients_confirmation_message_id_idx"
    ON "notice_recipients"("confirmation_message_id");

CREATE UNIQUE INDEX IF NOT EXISTS "notice_recipient_deliveries_store_id_flow_key_dedupe_key_key"
    ON "notice_recipient_deliveries"("store_id", "flow_key", "dedupe_key");

CREATE INDEX IF NOT EXISTS "notice_recipient_deliveries_status_next_attempt_at_idx"
    ON "notice_recipient_deliveries"("status", "next_attempt_at");

CREATE INDEX IF NOT EXISTS "notice_recipient_deliveries_store_id_flow_key_source_id_idx"
    ON "notice_recipient_deliveries"("store_id", "flow_key", "source_id");

CREATE INDEX IF NOT EXISTS "notice_recipient_deliveries_recipient_id_idx"
    ON "notice_recipient_deliveries"("recipient_id");

CREATE INDEX IF NOT EXISTS "notice_recipient_deliveries_provider_message_id_idx"
    ON "notice_recipient_deliveries"("provider_message_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notice_recipients_store_id_fkey') THEN
    ALTER TABLE "notice_recipients" ADD CONSTRAINT "notice_recipients_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notice_recipients_user_id_fkey') THEN
    ALTER TABLE "notice_recipients" ADD CONSTRAINT "notice_recipients_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notice_recipient_deliveries_store_id_fkey') THEN
    ALTER TABLE "notice_recipient_deliveries" ADD CONSTRAINT "notice_recipient_deliveries_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notice_recipient_deliveries_recipient_id_fkey') THEN
    ALTER TABLE "notice_recipient_deliveries" ADD CONSTRAINT "notice_recipient_deliveries_recipient_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "notice_recipients"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;
