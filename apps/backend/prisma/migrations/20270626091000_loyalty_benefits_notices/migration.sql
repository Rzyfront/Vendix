-- QUI-1492 · Fidelidad: beneficios de campañas y avisos.
--
-- DATA IMPACT:
--   Tables affected: loyalty_benefits, loyalty_benefit_accounts y loyalty_notices (nuevas); loyalty_ledger y loyalty_rewards (nuevas y vacías) reciben su llave a loyalty_benefits.
--   Expected row changes: ninguna; las tablas nacen vacías.
--   Destructive operations: ninguna.
--   FK/cascade risk: RESTRICT.
--   Idempotency: IF NOT EXISTS y guardas por catálogo; se puede correr dos veces.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "loyalty_benefits" (
    "id" SERIAL NOT NULL,
    "program_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "campaign_id" INTEGER,
    "kind" VARCHAR(20) NOT NULL,
    "multiplier" INTEGER NOT NULL DEFAULT 1,
    "coupon_id" INTEGER,
    "message" VARCHAR(160),
    "starts_at" TIMESTAMPTZ(6) NOT NULL,
    "ends_at" TIMESTAMPTZ(6),
    "created_by" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "loyalty_benefits_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_benefits_kind_check" CHECK ("kind" IN ('double_stamp', 'early_reward', 'coupon')),
    CONSTRAINT "loyalty_benefits_multiplier_check" CHECK ("multiplier" >= 1)
);

CREATE TABLE IF NOT EXISTS "loyalty_benefit_accounts" (
    "benefit_id" INTEGER NOT NULL,
    "account_id" INTEGER NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'active',
    "source_id" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "loyalty_benefit_accounts_pkey" PRIMARY KEY ("benefit_id","account_id"),
    CONSTRAINT "loyalty_benefit_accounts_status_check" CHECK ("status" IN ('active', 'used', 'ended'))
);

CREATE TABLE IF NOT EXISTS "loyalty_notices" (
    "id" SERIAL NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "account_id" INTEGER NOT NULL,
    "kind" VARCHAR(30) NOT NULL,
    "class" VARCHAR(20) NOT NULL,
    "channel" VARCHAR(20) NOT NULL,
    "campaign_id" INTEGER,
    "dedupe_key" VARCHAR(160) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'scheduled',
    "skip_reason" VARCHAR(60),
    "not_before" TIMESTAMPTZ(6),
    "sent_at" TIMESTAMPTZ(6),
    "crm_message_id" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "loyalty_notices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_notices_class_check" CHECK ("class" IN ('service', 'commercial')),
    CONSTRAINT "loyalty_notices_channel_check" CHECK ("channel" IN ('card', 'google', 'apple', 'whatsapp', 'email')),
    CONSTRAINT "loyalty_notices_status_check" CHECK ("status" IN ('scheduled', 'sending', 'sent', 'skipped', 'failed'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_benefits_campaign_id_key" ON "loyalty_benefits"("campaign_id");
CREATE INDEX IF NOT EXISTS "loyalty_benefits_program_id_idx" ON "loyalty_benefits"("program_id");
CREATE INDEX IF NOT EXISTS "loyalty_benefits_store_id_idx" ON "loyalty_benefits"("store_id");
CREATE INDEX IF NOT EXISTS "loyalty_benefits_coupon_id_idx" ON "loyalty_benefits"("coupon_id");
CREATE INDEX IF NOT EXISTS "loyalty_benefit_accounts_account_id_idx" ON "loyalty_benefit_accounts"("account_id");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_notices_dedupe_key_key" ON "loyalty_notices"("dedupe_key");
CREATE INDEX IF NOT EXISTS "loyalty_notices_account_id_sent_at_idx" ON "loyalty_notices"("account_id", "sent_at");
CREATE INDEX IF NOT EXISTS "loyalty_notices_status_not_before_idx" ON "loyalty_notices"("status", "not_before");
CREATE INDEX IF NOT EXISTS "loyalty_notices_organization_id_idx" ON "loyalty_notices"("organization_id");
CREATE INDEX IF NOT EXISTS "loyalty_notices_store_id_idx" ON "loyalty_notices"("store_id");
CREATE INDEX IF NOT EXISTS "loyalty_notices_campaign_id_idx" ON "loyalty_notices"("campaign_id");
CREATE INDEX IF NOT EXISTS "loyalty_notices_crm_message_id_idx" ON "loyalty_notices"("crm_message_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_ledger_benefit_id_fkey') THEN
    ALTER TABLE "loyalty_ledger"
      ADD CONSTRAINT "loyalty_ledger_benefit_id_fkey"
      FOREIGN KEY ("benefit_id") REFERENCES "loyalty_benefits"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_rewards_benefit_id_fkey') THEN
    ALTER TABLE "loyalty_rewards"
      ADD CONSTRAINT "loyalty_rewards_benefit_id_fkey"
      FOREIGN KEY ("benefit_id") REFERENCES "loyalty_benefits"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_benefits_program_id_fkey') THEN
    ALTER TABLE "loyalty_benefits"
      ADD CONSTRAINT "loyalty_benefits_program_id_fkey"
      FOREIGN KEY ("program_id") REFERENCES "loyalty_programs"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_benefits_store_id_fkey') THEN
    ALTER TABLE "loyalty_benefits"
      ADD CONSTRAINT "loyalty_benefits_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_benefit_accounts_benefit_id_fkey') THEN
    ALTER TABLE "loyalty_benefit_accounts"
      ADD CONSTRAINT "loyalty_benefit_accounts_benefit_id_fkey"
      FOREIGN KEY ("benefit_id") REFERENCES "loyalty_benefits"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_benefit_accounts_account_id_fkey') THEN
    ALTER TABLE "loyalty_benefit_accounts"
      ADD CONSTRAINT "loyalty_benefit_accounts_account_id_fkey"
      FOREIGN KEY ("account_id") REFERENCES "loyalty_accounts"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_notices_organization_id_fkey') THEN
    ALTER TABLE "loyalty_notices"
      ADD CONSTRAINT "loyalty_notices_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_notices_store_id_fkey') THEN
    ALTER TABLE "loyalty_notices"
      ADD CONSTRAINT "loyalty_notices_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_notices_account_id_fkey') THEN
    ALTER TABLE "loyalty_notices"
      ADD CONSTRAINT "loyalty_notices_account_id_fkey"
      FOREIGN KEY ("account_id") REFERENCES "loyalty_accounts"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
