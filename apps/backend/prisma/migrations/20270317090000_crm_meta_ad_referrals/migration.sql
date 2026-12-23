-- QUI-1216: origen por anuncio de Meta («Click to WhatsApp») en el CRM.
--
-- DATA IMPACT:
--   Tables affected: 3 tablas NUEVAS (crm_ad_campaigns, crm_ads, crm_ad_chats);
--     columnas nuevas NULAS en crm_conversations (ad_id, ad_referred_at) y
--     store_users (crm_ad_id, crm_ad_at).
--   Expected row changes: 0. No DML.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: ninguna FK con CASCADE. store_id -> stores RESTRICT;
--     crm_ad_chats -> crm_ads/crm_conversations RESTRICT; las columnas nuevas de
--     crm_conversations y store_users -> crm_ads SET NULL; crm_ads.campaign_id ->
--     crm_ad_campaigns SET NULL.
--   Locks: ADD COLUMN nula (solo metadatos) bajo lock_timeout; las FK sobre las
--     tablas existentes se crean NOT VALID (columnas recién creadas, todas NULL).
--     Sin índices nuevos en tablas existentes.
--   Idempotency: IF NOT EXISTS en tablas, columnas e índices; FKs protegidas con pg_constraint.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "crm_ad_campaigns" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "investment_amount" DECIMAL(14,2),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "crm_ad_campaigns_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "crm_ad_campaigns_store_id_name_key" ON "crm_ad_campaigns"("store_id", "name");

CREATE TABLE IF NOT EXISTS "crm_ads" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "source_id" VARCHAR(120) NOT NULL,
  "source_type" VARCHAR(20) NOT NULL,
  "headline" VARCHAR(300),
  "body" TEXT,
  "source_url" VARCHAR(1000),
  "campaign_id" INTEGER,
  "investment_amount" DECIMAL(14,2),
  "first_seen_at" TIMESTAMP(6) NOT NULL,
  "last_seen_at" TIMESTAMP(6) NOT NULL,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "crm_ads_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "crm_ads_store_id_source_id_key" ON "crm_ads"("store_id", "source_id");
CREATE INDEX IF NOT EXISTS "crm_ads_campaign_id_idx" ON "crm_ads"("campaign_id");

CREATE TABLE IF NOT EXISTS "crm_ad_chats" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "ad_id" INTEGER NOT NULL,
  "conversation_id" INTEGER NOT NULL,
  "provider_message_id" VARCHAR(255) NOT NULL,
  "ctwa_clid" VARCHAR(255),
  "new_contact" BOOLEAN NOT NULL DEFAULT false,
  "first_chat_at" TIMESTAMP(6) NOT NULL,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "crm_ad_chats_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "crm_ad_chats_ad_id_conversation_id_key" ON "crm_ad_chats"("ad_id", "conversation_id");
CREATE INDEX IF NOT EXISTS "crm_ad_chats_store_id_first_chat_at_idx" ON "crm_ad_chats"("store_id", "first_chat_at");
CREATE INDEX IF NOT EXISTS "crm_ad_chats_conversation_id_idx" ON "crm_ad_chats"("conversation_id");

ALTER TABLE "crm_conversations" ADD COLUMN IF NOT EXISTS "ad_id" INTEGER;
ALTER TABLE "crm_conversations" ADD COLUMN IF NOT EXISTS "ad_referred_at" TIMESTAMP(6);
ALTER TABLE "store_users" ADD COLUMN IF NOT EXISTS "crm_ad_id" INTEGER;
ALTER TABLE "store_users" ADD COLUMN IF NOT EXISTS "crm_ad_at" TIMESTAMP(6);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_ad_campaigns_store_id_fkey') THEN
    ALTER TABLE "crm_ad_campaigns" ADD CONSTRAINT "crm_ad_campaigns_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_ads_store_id_fkey') THEN
    ALTER TABLE "crm_ads" ADD CONSTRAINT "crm_ads_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_ads_campaign_id_fkey') THEN
    ALTER TABLE "crm_ads" ADD CONSTRAINT "crm_ads_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "crm_ad_campaigns"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_ad_chats_store_id_fkey') THEN
    ALTER TABLE "crm_ad_chats" ADD CONSTRAINT "crm_ad_chats_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_ad_chats_ad_id_fkey') THEN
    ALTER TABLE "crm_ad_chats" ADD CONSTRAINT "crm_ad_chats_ad_id_fkey" FOREIGN KEY ("ad_id") REFERENCES "crm_ads"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_ad_chats_conversation_id_fkey') THEN
    ALTER TABLE "crm_ad_chats" ADD CONSTRAINT "crm_ad_chats_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "crm_conversations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_conversations_ad_id_fkey') THEN
    ALTER TABLE "crm_conversations" ADD CONSTRAINT "crm_conversations_ad_id_fkey" FOREIGN KEY ("ad_id") REFERENCES "crm_ads"("id") ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_users_crm_ad_id_fkey') THEN
    ALTER TABLE "store_users" ADD CONSTRAINT "store_users_crm_ad_id_fkey" FOREIGN KEY ("crm_ad_id") REFERENCES "crm_ads"("id") ON DELETE SET NULL ON UPDATE NO ACTION NOT VALID;
  END IF;
END $$;
