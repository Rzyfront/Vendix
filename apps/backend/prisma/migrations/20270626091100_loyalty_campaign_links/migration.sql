-- QUI-1492 · Fidelidad: enlaces con campañas, mensajes y cupones.
--
-- DATA IMPACT:
--   Tables affected: crm_campaigns (+1 columna opcional); crm_messages y coupons solo son referidas.
--   Expected row changes: ninguna; las campañas actuales quedan con la columna en NULL.
--   Destructive operations: ninguna.
--   FK/cascade risk: SET NULL.
--   Idempotency: IF NOT EXISTS y guardas por catálogo; se puede correr dos veces.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "crm_campaigns" ADD COLUMN IF NOT EXISTS "loyalty_program_id" INTEGER;

CREATE INDEX IF NOT EXISTS "crm_campaigns_loyalty_program_id_idx" ON "crm_campaigns"("loyalty_program_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_campaigns_loyalty_program_id_fkey') THEN
    ALTER TABLE "crm_campaigns"
      ADD CONSTRAINT "crm_campaigns_loyalty_program_id_fkey"
      FOREIGN KEY ("loyalty_program_id") REFERENCES "loyalty_programs"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_benefits_campaign_id_fkey') THEN
    ALTER TABLE "loyalty_benefits"
      ADD CONSTRAINT "loyalty_benefits_campaign_id_fkey"
      FOREIGN KEY ("campaign_id") REFERENCES "crm_campaigns"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_benefits_coupon_id_fkey') THEN
    ALTER TABLE "loyalty_benefits"
      ADD CONSTRAINT "loyalty_benefits_coupon_id_fkey"
      FOREIGN KEY ("coupon_id") REFERENCES "coupons"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_notices_campaign_id_fkey') THEN
    ALTER TABLE "loyalty_notices"
      ADD CONSTRAINT "loyalty_notices_campaign_id_fkey"
      FOREIGN KEY ("campaign_id") REFERENCES "crm_campaigns"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_notices_crm_message_id_fkey') THEN
    ALTER TABLE "loyalty_notices"
      ADD CONSTRAINT "loyalty_notices_crm_message_id_fkey"
      FOREIGN KEY ("crm_message_id") REFERENCES "crm_messages"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;
