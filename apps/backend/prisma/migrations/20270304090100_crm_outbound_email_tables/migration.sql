-- QUI-1198 · Bandeja con todos los correos enviados a clientes (P1, esquema).
--
-- Columnas opcionales en crm_messages para registrar cada correo saliente a un
-- cliente (origen, plantilla, destinatario, HTML en S3, motivo del estado,
-- referencia de negocio, reenvío) y dos tablas hijas: historial de estados de
-- entrega (crm_message_events) y adjuntos copiados a S3
-- (crm_message_attachments). Los índices de crm_messages se crean en
-- migraciones CONCURRENTLY aparte (20270304090110-090160) y la FK de reenvío
-- se valida en 20270304090170, para no bloquear las escrituras de campañas y
-- de la Bandeja mientras se construyen.
--
-- DATA IMPACT:
--   Tables affected: crm_messages (solo esquema: 16 columnas nuevas nulas o con
--     DEFAULT constante, sin reescritura); tablas nuevas vacías
--     crm_message_events y crm_message_attachments.
--   Expected row changes: 0. Sin backfill: las filas existentes quedan con
--     origin NULL, is_automatic=false y content_protected=false (la Bandeja las
--     muestra como hoy).
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni CASCADE.
--   FK/cascade risk: crm_messages.resent_from_message_id -> crm_messages
--     ON DELETE SET NULL (NOT VALID aquí; VALIDATE en 20270304090170). Tablas
--     hijas -> stores y crm_messages ON DELETE RESTRICT.
--   Idempotency: ADD COLUMN IF NOT EXISTS, CREATE TABLE/INDEX IF NOT EXISTS,
--     ADD CONSTRAINT protegido por pg_constraint.
--   Approval: plan ODD QUI-1198 (odd/tasks/bandeja-correos-enviados.md, D1).

-- Un ALTER TABLE espera ACCESS EXCLUSIVE: si una lectura larga retiene
-- crm_messages, mejor fallar rápido que encolar los envíos detrás.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "crm_messages"
  ADD COLUMN IF NOT EXISTS "origin" "crm_message_origin_enum",
  ADD COLUMN IF NOT EXISTS "origin_key" VARCHAR(80),
  ADD COLUMN IF NOT EXISTS "origin_name" VARCHAR(160),
  ADD COLUMN IF NOT EXISTS "template_key" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "email_template_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "is_automatic" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "to_address" VARCHAR(254),
  ADD COLUMN IF NOT EXISTS "html_s3_key" TEXT,
  ADD COLUMN IF NOT EXISTS "storage_status" VARCHAR(20),
  ADD COLUMN IF NOT EXISTS "content_protected" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "provider_message_id_alt" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "bounced_at" TIMESTAMP(6),
  ADD COLUMN IF NOT EXISTS "status_reason_code" VARCHAR(60),
  ADD COLUMN IF NOT EXISTS "business_ref_type" VARCHAR(40),
  ADD COLUMN IF NOT EXISTS "business_ref_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "resent_from_message_id" INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_messages_resent_from_message_id_fkey'
  ) THEN
    ALTER TABLE "crm_messages"
      ADD CONSTRAINT "crm_messages_resent_from_message_id_fkey"
      FOREIGN KEY ("resent_from_message_id") REFERENCES "crm_messages"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "crm_message_events" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "message_id" INTEGER NOT NULL,
    "event_type" VARCHAR(30) NOT NULL,
    "provider" VARCHAR(30) NOT NULL,
    "provider_event_id" VARCHAR(160),
    "reason_code" VARCHAR(60),
    "reason_text" VARCHAR(300),
    "raw" JSONB,
    "occurred_at" TIMESTAMP(6) NOT NULL,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "crm_message_events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "crm_message_attachments" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "message_id" INTEGER NOT NULL,
    "filename" VARCHAR(255) NOT NULL,
    "content_type" VARCHAR(120) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "content_id" VARCHAR(160),
    "s3_key" TEXT,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "crm_message_attachments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "crm_message_events_provider_provider_event_id_key" ON "crm_message_events"("provider", "provider_event_id");
CREATE INDEX IF NOT EXISTS "crm_message_events_message_id_occurred_at_idx" ON "crm_message_events"("message_id", "occurred_at");
CREATE INDEX IF NOT EXISTS "crm_message_events_store_id_idx" ON "crm_message_events"("store_id");
CREATE INDEX IF NOT EXISTS "crm_message_attachments_message_id_idx" ON "crm_message_attachments"("message_id");
CREATE INDEX IF NOT EXISTS "crm_message_attachments_store_id_idx" ON "crm_message_attachments"("store_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_message_events_store_id_fkey') THEN
    ALTER TABLE "crm_message_events" ADD CONSTRAINT "crm_message_events_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_message_events_message_id_fkey') THEN
    ALTER TABLE "crm_message_events" ADD CONSTRAINT "crm_message_events_message_id_fkey"
      FOREIGN KEY ("message_id") REFERENCES "crm_messages"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_message_attachments_store_id_fkey') THEN
    ALTER TABLE "crm_message_attachments" ADD CONSTRAINT "crm_message_attachments_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_message_attachments_message_id_fkey') THEN
    ALTER TABLE "crm_message_attachments" ADD CONSTRAINT "crm_message_attachments_message_id_fkey"
      FOREIGN KEY ("message_id") REFERENCES "crm_messages"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
