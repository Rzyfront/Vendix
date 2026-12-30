-- QUI-1492 · Fidelidad: envío de los avisos de la tarjeta.
--
-- De qué premio o beneficio habla cada aviso, sus intentos, y lo que elige la
-- tienda: el medio cuando no hay billetera, cuántos por semana y a los cuántos
-- días sin comprar se recuerda la tarjeta.
--
-- DATA IMPACT:
--   Tables affected: loyalty_notices (+4 columnas y 2 llaves) y store_loyalty_settings (+4 columnas y 1 llave).
--   Expected row changes: ninguna fila cambia; las tiendas existentes toman los valores de fábrica.
--   Destructive operations: ninguna.
--   FK/cascade risk: RESTRICT; la plantilla usa SET NULL (sin plantilla, no sale por WhatsApp).
--   Idempotency: IF NOT EXISTS y guardas por catálogo; se puede correr dos veces.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "loyalty_notices"
  ADD COLUMN IF NOT EXISTS "reward_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "benefit_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "last_error" VARCHAR(500);

ALTER TABLE "store_loyalty_settings"
  ADD COLUMN IF NOT EXISTS "notice_channel" VARCHAR(20),
  ADD COLUMN IF NOT EXISTS "notice_template_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "notices_per_week" INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS "away_days" INTEGER DEFAULT 30;

CREATE INDEX IF NOT EXISTS "loyalty_notices_reward_id_idx" ON "loyalty_notices"("reward_id");
CREATE INDEX IF NOT EXISTS "loyalty_notices_benefit_id_idx" ON "loyalty_notices"("benefit_id");
CREATE INDEX IF NOT EXISTS "store_loyalty_settings_notice_template_id_idx" ON "store_loyalty_settings"("notice_template_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_notices_reward_id_fkey') THEN
    ALTER TABLE "loyalty_notices"
      ADD CONSTRAINT "loyalty_notices_reward_id_fkey"
      FOREIGN KEY ("reward_id") REFERENCES "loyalty_rewards"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_notices_benefit_id_fkey') THEN
    ALTER TABLE "loyalty_notices"
      ADD CONSTRAINT "loyalty_notices_benefit_id_fkey"
      FOREIGN KEY ("benefit_id") REFERENCES "loyalty_benefits"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_loyalty_settings_notice_template_id_fkey') THEN
    ALTER TABLE "store_loyalty_settings"
      ADD CONSTRAINT "store_loyalty_settings_notice_template_id_fkey"
      FOREIGN KEY ("notice_template_id") REFERENCES "crm_message_templates"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_loyalty_settings_notice_channel_check') THEN
    ALTER TABLE "store_loyalty_settings"
      ADD CONSTRAINT "store_loyalty_settings_notice_channel_check"
      CHECK ("notice_channel" IN ('whatsapp', 'email'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_loyalty_settings_notices_per_week_check') THEN
    ALTER TABLE "store_loyalty_settings"
      ADD CONSTRAINT "store_loyalty_settings_notices_per_week_check"
      CHECK ("notices_per_week" BETWEEN 0 AND 2);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_loyalty_settings_away_days_check') THEN
    ALTER TABLE "store_loyalty_settings"
      ADD CONSTRAINT "store_loyalty_settings_away_days_check"
      CHECK ("away_days" BETWEEN 7 AND 365);
  END IF;
END $$;
