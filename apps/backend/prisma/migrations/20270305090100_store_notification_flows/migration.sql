-- QUI-1196 · Configuración de flujos de notificación por tienda. La tabla solo
-- guarda lo que una tienda cambie: sin fila, cada flujo toma el default del
-- catálogo, que reproduce los avisos de hoy. No hay backfill.
-- DATA IMPACT:
-- Tables affected: store_notification_flows (new table), no existing table changes
-- Expected row changes: none
-- Destructive operations: none
-- FK/cascade risk: store_notification_flows.store_id -> stores ON DELETE CASCADE
--   (child configuration rows only, same as template_assignments; stores are
--   never deleted by this migration)
-- Idempotency: CREATE TABLE / INDEX IF NOT EXISTS, guarded ADD CONSTRAINT

CREATE TABLE IF NOT EXISTS "store_notification_flows" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "flow_key" VARCHAR(100) NOT NULL,
  "enabled" BOOLEAN,
  "in_app" BOOLEAN,
  "sound" VARCHAR(64),
  "email_enabled" BOOLEAN,
  "whatsapp_enabled" BOOLEAN,
  "recipients" JSONB,
  "params" JSONB,
  "needs_attention" BOOLEAN NOT NULL DEFAULT false,
  "attention_reason" VARCHAR(60),
  "attention_since" TIMESTAMP(6),
  "updated_by_user_id" INTEGER,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "store_notification_flows_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "store_notification_flows_store_id_flow_key_key"
  ON "store_notification_flows"("store_id", "flow_key");
CREATE INDEX IF NOT EXISTS "store_notification_flows_store_id_needs_attention_idx"
  ON "store_notification_flows"("store_id", "needs_attention");

-- lock-audit-ok: new empty table; the FK validates zero rows and only takes a brief lock on stores.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_notification_flows_store_id_fkey') THEN
    ALTER TABLE "store_notification_flows"
      ADD CONSTRAINT "store_notification_flows_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;
END $$;
