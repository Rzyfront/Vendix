-- QUI-1380 · Aprobar cambios por WhatsApp: cambios propuestos e interruptor por
-- tienda.
--
-- DATA IMPACT:
--   Tables affected: platform_whatsapp_approvals (nueva) y
--   platform_whatsapp_store_settings (columna nueva con valor por defecto).
--   Expected row changes: 0. Sin DML; las aprobaciones nacen apagadas.
--   Destructive operations: ninguna.
--   FK/cascade risk: las tres llaves son ON DELETE SET NULL: el registro de lo
--   aprobado sobrevive a la persona, al celular y a la tienda.
--   Idempotency: IF NOT EXISTS, pg_type y pg_constraint.

SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'platform_whatsapp_approval_status_enum' AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE "platform_whatsapp_approval_status_enum" AS ENUM (
      'pending', 'awaiting_amount', 'executing', 'applied', 'failed', 'unknown', 'changed', 'cancelled', 'superseded'
    );
  END IF;
END $$;

ALTER TABLE "platform_whatsapp_store_settings" ADD COLUMN IF NOT EXISTS "approvals_enabled" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "platform_whatsapp_approvals" (
  "id" SERIAL NOT NULL,
  "link_id" INTEGER,
  "user_id" INTEGER,
  "store_id" INTEGER,
  "conversation_id" INTEGER,
  "action" VARCHAR(80) NOT NULL,
  "arguments" JSON NOT NULL,
  "summary" TEXT NOT NULL,
  "preview_hash" CHAR(64) NOT NULL,
  "amount" DECIMAL(18,2),
  "status" "platform_whatsapp_approval_status_enum" NOT NULL DEFAULT 'pending',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "result" VARCHAR(500),
  "expires_at" TIMESTAMP(6) NOT NULL,
  "approved_at" TIMESTAMP(6),
  "finished_at" TIMESTAMP(6),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "platform_whatsapp_approvals_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "platform_whatsapp_approvals_link_id_status_idx" ON "platform_whatsapp_approvals"("link_id", "status");
CREATE INDEX IF NOT EXISTS "platform_whatsapp_approvals_user_id_idx" ON "platform_whatsapp_approvals"("user_id");
CREATE INDEX IF NOT EXISTS "platform_whatsapp_approvals_store_id_created_at_idx" ON "platform_whatsapp_approvals"("store_id", "created_at" DESC);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_approvals_link_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_approvals" ADD CONSTRAINT "platform_whatsapp_approvals_link_id_fkey"
      FOREIGN KEY ("link_id") REFERENCES "platform_whatsapp_links"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_approvals_user_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_approvals" ADD CONSTRAINT "platform_whatsapp_approvals_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_approvals_store_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_approvals" ADD CONSTRAINT "platform_whatsapp_approvals_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;
