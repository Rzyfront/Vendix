-- QUI-1380 · Preguntarle a Vex por WhatsApp: tienda que la persona consulta e
-- interruptor por tienda.
--
-- DATA IMPACT:
--   Tables affected: platform_whatsapp_links, platform_whatsapp_store_settings
--   (tablas del canal de Vendix, sin tráfico: el canal está apagado).
--   Expected row changes: 0. Sin DML; las consultas nacen apagadas.
--   Destructive operations: ninguna.
--   FK/cascade risk: active_store_id es ON DELETE SET NULL: sin tienda, la
--   persona vuelve a elegir.
--   Idempotency: IF NOT EXISTS y pg_constraint.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "platform_whatsapp_links" ADD COLUMN IF NOT EXISTS "active_store_id" INTEGER;
ALTER TABLE "platform_whatsapp_store_settings" ADD COLUMN IF NOT EXISTS "assistant_enabled" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "platform_whatsapp_links_active_store_id_idx" ON "platform_whatsapp_links"("active_store_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_links_active_store_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_links" ADD CONSTRAINT "platform_whatsapp_links_active_store_id_fkey"
      FOREIGN KEY ("active_store_id")
      REFERENCES "stores"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;
