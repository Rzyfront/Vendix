-- QUI-1197 — Módulo Pagos + Asistente de validación de pagos (PR1).
-- Plan: odd/tasks/qui-1197-pagos-validacion.md
--
-- DATA IMPACT:
--   Tables affected: 7 tablas NUEVAS (vacías); `permissions` (+2 filas);
--     `role_permissions` (+2 filas por cada rol de sistema owner/admin/manager).
--   Expected row changes: 2 inserts en permissions; ≤6 inserts en role_permissions.
--     Ninguna fila existente se modifica ni se borra.
--   Destructive operations: none.
--   FK/cascade risk: none. Todas las FK nuevas son ON DELETE RESTRICT y salen
--     de tablas nuevas hacia stores / bank_accounts; ninguna FK entra a tablas
--     existentes.
--   Enum: `notification_type_enum` + 'payment_rejected' (ADD VALUE IF NOT EXISTS,
--     no se usa en esta misma migración).
--   Idempotency: tipos con DO $$ guard, CREATE TABLE/INDEX IF NOT EXISTS, FKs con
--     guard en pg_constraint, INSERT ... ON CONFLICT DO NOTHING.
--   Approval: migración aditiva pedida en el brief del PR (alcance 1 y 6).

-- 1. Enums ------------------------------------------------------------------
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'payment_rejected';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'bank_payment_notice_status_enum') THEN
    CREATE TYPE "bank_payment_notice_status_enum" AS ENUM ('unassigned', 'assigned', 'untrusted', 'discarded');
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'payment_validation_status_enum') THEN
    CREATE TYPE "payment_validation_status_enum" AS ENUM ('pending', 'validated', 'rejected');
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'payment_assistant_mode_enum') THEN
    CREATE TYPE "payment_assistant_mode_enum" AS ENUM ('indicator', 'auto');
  END IF;
END $$;

-- 2. Configuración del asistente ----------------------------------------------
CREATE TABLE IF NOT EXISTS "payment_assistant_settings" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "notices_email_enabled" BOOLEAN NOT NULL DEFAULT false,
  "ai_enabled" BOOLEAN NOT NULL DEFAULT false,
  "mode" "payment_assistant_mode_enum" NOT NULL DEFAULT 'indicator',
  "window_before_minutes" INTEGER NOT NULL DEFAULT 10,
  "window_after_minutes" INTEGER NOT NULL DEFAULT 4320,
  "pos_window_minutes" INTEGER NOT NULL DEFAULT 15,
  "amount_tolerance_abs" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "amount_tolerance_pct" DECIMAL(5,2) NOT NULL DEFAULT 0,
  "auto_threshold" INTEGER NOT NULL DEFAULT 80,
  "auto_max_amount" DECIMAL(14,2) NOT NULL DEFAULT 2000000,
  "mailbox_local_part" VARCHAR(64),
  "mailbox_domain" VARCHAR(255),
  "mailbox_rotated_at" TIMESTAMPTZ(6),
  "authorized_forwarder_email" VARCHAR(255),
  "last_notice_at" TIMESTAMPTZ(6),
  "gmail_code_encrypted" TEXT,
  "gmail_code_received_at" TIMESTAMPTZ(6),
  "gmail_code_expires_at" TIMESTAMPTZ(6),
  "updated_by_user_id" INTEGER,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_assistant_settings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_assistant_settings_store_id_key" ON "payment_assistant_settings"("store_id");
CREATE UNIQUE INDEX IF NOT EXISTS "payment_assistant_settings_mailbox_local_part_key" ON "payment_assistant_settings"("mailbox_local_part");

CREATE TABLE IF NOT EXISTS "payment_assistant_destination_accounts" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "settings_id" INTEGER NOT NULL,
  "bank_account_id" INTEGER NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_assistant_destination_accounts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_assistant_destination_accounts_store_id_bank_accoun_key" ON "payment_assistant_destination_accounts"("store_id", "bank_account_id");
CREATE INDEX IF NOT EXISTS "payment_assistant_destination_accounts_settings_id_idx" ON "payment_assistant_destination_accounts"("settings_id");

-- 3. Avisos bancarios y usos ---------------------------------------------------
CREATE TABLE IF NOT EXISTS "bank_payment_notices" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "status" "bank_payment_notice_status_enum" NOT NULL,
  "bank" VARCHAR(40),
  "amount" DECIMAL(14,2),
  "currency" VARCHAR(10) NOT NULL DEFAULT 'COP',
  "occurred_at" TIMESTAMPTZ(6),
  "destination_account_last4" VARCHAR(8),
  "payer_name" VARCHAR(200),
  "reference" VARCHAR(120),
  "parse_status" VARCHAR(20) NOT NULL,
  "signature_method" VARCHAR(10) NOT NULL DEFAULT 'none',
  "signature_verified" BOOLEAN NOT NULL DEFAULT false,
  "signing_domain" VARCHAR(255),
  "forwarder_authorized" BOOLEAN NOT NULL DEFAULT false,
  "status_reason" VARCHAR(60),
  "ses_message_id" VARCHAR(255) NOT NULL,
  "content_hash" VARCHAR(64) NOT NULL,
  "raw_bucket" VARCHAR(255),
  "raw_key" VARCHAR(512),
  "raw_expires_at" TIMESTAMPTZ(6),
  "received_at" TIMESTAMPTZ(6) NOT NULL,
  "discarded_by_user_id" INTEGER,
  "discarded_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bank_payment_notices_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "bank_payment_notices_store_id_ses_message_id_key" ON "bank_payment_notices"("store_id", "ses_message_id");
CREATE UNIQUE INDEX IF NOT EXISTS "bank_payment_notices_store_id_content_hash_key" ON "bank_payment_notices"("store_id", "content_hash");
CREATE INDEX IF NOT EXISTS "bank_payment_notices_store_id_status_received_at_idx" ON "bank_payment_notices"("store_id", "status", "received_at");
CREATE INDEX IF NOT EXISTS "bank_payment_notices_store_id_amount_occurred_at_idx" ON "bank_payment_notices"("store_id", "amount", "occurred_at");

-- Un aviso concilia UNA sola vez (notice_id único) y un pago consume un solo
-- aviso (store_id, source_type, source_id único).
CREATE TABLE IF NOT EXISTS "bank_payment_notice_uses" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "notice_id" INTEGER NOT NULL,
  "source_type" VARCHAR(30) NOT NULL,
  "source_id" INTEGER NOT NULL,
  "used_by_user_id" INTEGER,
  "method" VARCHAR(20) NOT NULL,
  "used_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bank_payment_notice_uses_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "bank_payment_notice_uses_notice_id_key" ON "bank_payment_notice_uses"("notice_id");
CREATE UNIQUE INDEX IF NOT EXISTS "bank_payment_notice_uses_store_id_source_type_source_id_key" ON "bank_payment_notice_uses"("store_id", "source_type", "source_id");

-- 4. Validación de pagos ---------------------------------------------------------
CREATE TABLE IF NOT EXISTS "payment_validation_records" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "source_type" VARCHAR(30) NOT NULL,
  "source_id" INTEGER NOT NULL,
  "status" "payment_validation_status_enum" NOT NULL DEFAULT 'pending',
  "validation_source" VARCHAR(20),
  "notice_id" INTEGER,
  "score" INTEGER,
  "explanation" VARCHAR(500),
  "validated_by_user_id" INTEGER,
  "validated_at" TIMESTAMPTZ(6),
  "rejected_by_user_id" INTEGER,
  "rejected_at" TIMESTAMPTZ(6),
  "rejection_reason" VARCHAR(500),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_validation_records_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_validation_records_store_id_source_type_source_id_key" ON "payment_validation_records"("store_id", "source_type", "source_id");
CREATE INDEX IF NOT EXISTS "payment_validation_records_store_id_status_idx" ON "payment_validation_records"("store_id", "status");

CREATE TABLE IF NOT EXISTS "payment_validation_events" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "record_id" INTEGER NOT NULL,
  "action" VARCHAR(30) NOT NULL,
  "actor_user_id" INTEGER,
  "reason" VARCHAR(500),
  "payload" JSONB,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_validation_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "payment_validation_events_store_id_record_id_created_at_idx" ON "payment_validation_events"("store_id", "record_id", "created_at");

-- 5. Consumo de IA del asistente -------------------------------------------------
CREATE TABLE IF NOT EXISTS "payment_assistant_ai_usage" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "kind" VARCHAR(30) NOT NULL,
  "tokens" INTEGER NOT NULL,
  "dedup_id" VARCHAR(120) NOT NULL,
  "source_type" VARCHAR(30),
  "source_id" INTEGER,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_assistant_ai_usage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_assistant_ai_usage_store_id_dedup_id_key" ON "payment_assistant_ai_usage"("store_id", "dedup_id");
CREATE INDEX IF NOT EXISTS "payment_assistant_ai_usage_store_id_created_at_idx" ON "payment_assistant_ai_usage"("store_id", "created_at");

-- 6. Llaves foráneas (todas RESTRICT, guardadas) ---------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_assistant_settings_store_id_fkey') THEN
    ALTER TABLE "payment_assistant_settings" ADD CONSTRAINT "payment_assistant_settings_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_assistant_destination_accounts_store_id_fkey') THEN
    ALTER TABLE "payment_assistant_destination_accounts" ADD CONSTRAINT "payment_assistant_destination_accounts_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_assistant_destination_accounts_settings_id_fkey') THEN
    ALTER TABLE "payment_assistant_destination_accounts" ADD CONSTRAINT "payment_assistant_destination_accounts_settings_id_fkey"
      FOREIGN KEY ("settings_id") REFERENCES "payment_assistant_settings"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_assistant_destination_accounts_bank_account_id_fkey') THEN
    ALTER TABLE "payment_assistant_destination_accounts" ADD CONSTRAINT "payment_assistant_destination_accounts_bank_account_id_fkey"
      FOREIGN KEY ("bank_account_id") REFERENCES "bank_accounts"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bank_payment_notices_store_id_fkey') THEN
    ALTER TABLE "bank_payment_notices" ADD CONSTRAINT "bank_payment_notices_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bank_payment_notice_uses_store_id_fkey') THEN
    ALTER TABLE "bank_payment_notice_uses" ADD CONSTRAINT "bank_payment_notice_uses_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bank_payment_notice_uses_notice_id_fkey') THEN
    ALTER TABLE "bank_payment_notice_uses" ADD CONSTRAINT "bank_payment_notice_uses_notice_id_fkey"
      FOREIGN KEY ("notice_id") REFERENCES "bank_payment_notices"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_validation_records_store_id_fkey') THEN
    ALTER TABLE "payment_validation_records" ADD CONSTRAINT "payment_validation_records_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_validation_events_store_id_fkey') THEN
    ALTER TABLE "payment_validation_events" ADD CONSTRAINT "payment_validation_events_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_validation_events_record_id_fkey') THEN
    ALTER TABLE "payment_validation_events" ADD CONSTRAINT "payment_validation_events_record_id_fkey"
      FOREIGN KEY ("record_id") REFERENCES "payment_validation_records"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_assistant_ai_usage_store_id_fkey') THEN
    ALTER TABLE "payment_assistant_ai_usage" ADD CONSTRAINT "payment_assistant_ai_usage_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- 7. Permisos del módulo Pagos (no dependen del permiso de configuración) --------
INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission", "created_at", "updated_at")
VALUES
  ('store:payments:view',
   'Ver el módulo Pagos: listado unificado, detalle, cola por validar y bandeja de avisos del banco',
   '/api/store/payment-center', 'GET', 'active', FALSE,
   CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('store:payments:validate',
   'Validar o rechazar pagos recibidos, enlazar avisos del banco y configurar el asistente de validación',
   '/api/store/payment-center', 'POST', 'active', FALSE,
   CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;

-- Roles de sistema (organization_id NULL) que el seed ya cubre: owner, admin,
-- manager. Supervisor y cajero no los reciben por defecto.
INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM "roles" r
JOIN "permissions" p ON p."name" IN ('store:payments:view', 'store:payments:validate')
WHERE r."name" IN ('owner', 'admin', 'manager')
  AND r."organization_id" IS NULL
ON CONFLICT DO NOTHING;
