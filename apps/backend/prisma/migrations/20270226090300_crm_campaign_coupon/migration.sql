-- QUI-1131 · Cupón real en las campañas de correo con plantilla: los tokens
-- `{{promotion.*}}` se llenan con el cupón elegido en la campaña.
-- DATA IMPACT:
-- Tables affected: crm_campaigns (new nullable column coupon_id)
-- Expected row changes: none (existing rows keep coupon_id NULL)
-- Destructive operations: none
-- FK/cascade risk: crm_campaigns.coupon_id -> coupons ON DELETE SET NULL
--   (deleting a coupon only unlinks it from the campaign)
-- Idempotency: ADD COLUMN IF NOT EXISTS, guarded ADD CONSTRAINT,
--   CREATE INDEX IF NOT EXISTS

ALTER TABLE "crm_campaigns" ADD COLUMN IF NOT EXISTS "coupon_id" INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_campaigns_coupon_id_fkey'
  ) THEN
    ALTER TABLE "crm_campaigns"
      ADD CONSTRAINT "crm_campaigns_coupon_id_fkey"
      FOREIGN KEY ("coupon_id") REFERENCES "coupons"("id")
      ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "crm_campaigns_coupon_id_idx" ON "crm_campaigns"("coupon_id");
