-- QUI-1380 · Canal de WhatsApp propio de Vendix: vinculación, permiso,
-- registro de mensajes, consumo por tienda y estado de plantillas.
--
-- DATA IMPACT:
--   Tables affected: ninguna existente. 8 tablas nuevas platform_whatsapp_*.
--   Expected row changes: 0. Sin DML: sin configuración el canal está apagado.
--   Destructive operations: ninguna. Sin DROP, UPDATE ni DELETE.
--   FK/cascade risk: users y stores son padres con ON DELETE SET NULL (la prueba
--   del permiso y el registro se conservan) o RESTRICT (interruptor, consumo y
--   preferencias por tienda, igual que notification_deliveries). El único
--   CASCADE borra las preferencias propias de un usuario borrado, igual que
--   notification_subscriptions: no son datos del negocio.
--   Idempotency: IF NOT EXISTS, y pg_type / pg_constraint donde no existe.

SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'platform_whatsapp_link_status_enum') THEN
    CREATE TYPE "platform_whatsapp_link_status_enum" AS ENUM ('active', 'closed');
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'platform_whatsapp_code_status_enum') THEN
    CREATE TYPE "platform_whatsapp_code_status_enum" AS ENUM ('issued', 'received', 'confirmed', 'cancelled');
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'platform_whatsapp_consent_action_enum') THEN
    CREATE TYPE "platform_whatsapp_consent_action_enum" AS ENUM ('granted', 'revoked', 'restored');
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'platform_whatsapp_message_direction_enum') THEN
    CREATE TYPE "platform_whatsapp_message_direction_enum" AS ENUM ('inbound', 'outbound');
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'platform_whatsapp_message_status_enum') THEN
    CREATE TYPE "platform_whatsapp_message_status_enum" AS ENUM ('received', 'sending', 'sent', 'delivered', 'read', 'failed');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "platform_whatsapp_links" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER,
    "phone" VARCHAR(20) NOT NULL,
    "meta_user_id" VARCHAR(191),
    "status" "platform_whatsapp_link_status_enum" NOT NULL DEFAULT 'active',
    "closed_reason" VARCHAR(20),
    "closed_at" TIMESTAMP(6),
    "closed_by" INTEGER,
    "opted_out_at" TIMESTAMP(6),
    "quiet_enabled" BOOLEAN NOT NULL DEFAULT false,
    "quiet_start" VARCHAR(5) NOT NULL DEFAULT '21:00',
    "quiet_end" VARCHAR(5) NOT NULL DEFAULT '07:00',
    "last_used_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_whatsapp_links_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "platform_whatsapp_link_codes" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER,
    "store_id" INTEGER,
    "code_hash" CHAR(64) NOT NULL,
    "status" "platform_whatsapp_code_status_enum" NOT NULL DEFAULT 'issued',
    "consent_version" VARCHAR(20) NOT NULL,
    "received_phone" VARCHAR(20),
    "received_meta_user_id" VARCHAR(191),
    "received_at" TIMESTAMP(6),
    "expires_at" TIMESTAMP(6) NOT NULL,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_whatsapp_link_codes_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "platform_whatsapp_consents" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER,
    "link_id" INTEGER,
    "action" "platform_whatsapp_consent_action_enum" NOT NULL,
    "medium" VARCHAR(20) NOT NULL,
    "phone" VARCHAR(20) NOT NULL,
    "text_version" VARCHAR(20),
    "text" TEXT,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_whatsapp_consents_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "platform_whatsapp_messages" (
    "id" SERIAL NOT NULL,
    "direction" "platform_whatsapp_message_direction_enum" NOT NULL,
    "provider_message_id" VARCHAR(191),
    "reference" VARCHAR(191),
    "link_id" INTEGER,
    "user_id" INTEGER,
    "store_id" INTEGER,
    "sender_key" CHAR(64),
    "kind" VARCHAR(40) NOT NULL,
    "template_name" VARCHAR(120),
    "status" "platform_whatsapp_message_status_enum" NOT NULL,
    "category" VARCHAR(20),
    "period_start" DATE,
    "cost" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "error" VARCHAR(500),
    "link_token" VARCHAR(64),
    "link_path" VARCHAR(255),
    "link_expires_at" TIMESTAMP(6),
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_whatsapp_messages_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "platform_whatsapp_store_settings" (
    "store_id" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "blocked" BOOLEAN NOT NULL DEFAULT false,
    "monthly_limit" INTEGER,
    "updated_by" INTEGER,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_whatsapp_store_settings_pkey" PRIMARY KEY ("store_id")
);

CREATE TABLE IF NOT EXISTS "platform_whatsapp_usage" (
    "store_id" INTEGER NOT NULL,
    "period_start" DATE NOT NULL,
    "messages" INTEGER NOT NULL DEFAULT 0,
    "cost" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "limit_notified_at" TIMESTAMP(6),
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_whatsapp_usage_pkey" PRIMARY KEY ("store_id","period_start")
);

CREATE TABLE IF NOT EXISTS "platform_whatsapp_preferences" (
    "store_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "notice" VARCHAR(40) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "always" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_whatsapp_preferences_pkey" PRIMARY KEY ("store_id","user_id","notice")
);

CREATE TABLE IF NOT EXISTS "platform_whatsapp_templates" (
    "id" SERIAL NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "language" VARCHAR(10) NOT NULL,
    "status" VARCHAR(30) NOT NULL,
    "category" VARCHAR(20) NOT NULL,
    "rejection_reason" VARCHAR(500),
    "meta_template_id" VARCHAR(64),
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_whatsapp_templates_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "platform_whatsapp_links_user_id_status_idx" ON "platform_whatsapp_links"("user_id", "status");

CREATE INDEX IF NOT EXISTS "platform_whatsapp_links_phone_status_idx" ON "platform_whatsapp_links"("phone", "status");

CREATE INDEX IF NOT EXISTS "platform_whatsapp_links_meta_user_id_idx" ON "platform_whatsapp_links"("meta_user_id");

CREATE UNIQUE INDEX IF NOT EXISTS "platform_whatsapp_link_codes_code_hash_key" ON "platform_whatsapp_link_codes"("code_hash");

CREATE INDEX IF NOT EXISTS "platform_whatsapp_link_codes_user_id_created_at_idx" ON "platform_whatsapp_link_codes"("user_id", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "platform_whatsapp_link_codes_received_phone_status_idx" ON "platform_whatsapp_link_codes"("received_phone", "status");

CREATE INDEX IF NOT EXISTS "platform_whatsapp_consents_user_id_created_at_idx" ON "platform_whatsapp_consents"("user_id", "created_at" DESC);

CREATE UNIQUE INDEX IF NOT EXISTS "platform_whatsapp_messages_provider_message_id_key" ON "platform_whatsapp_messages"("provider_message_id");

CREATE UNIQUE INDEX IF NOT EXISTS "platform_whatsapp_messages_reference_key" ON "platform_whatsapp_messages"("reference");

CREATE UNIQUE INDEX IF NOT EXISTS "platform_whatsapp_messages_link_token_key" ON "platform_whatsapp_messages"("link_token");

CREATE INDEX IF NOT EXISTS "platform_whatsapp_messages_store_id_created_at_idx" ON "platform_whatsapp_messages"("store_id", "created_at" DESC);

CREATE INDEX IF NOT EXISTS "platform_whatsapp_messages_sender_key_kind_created_at_idx" ON "platform_whatsapp_messages"("sender_key", "kind", "created_at");

CREATE INDEX IF NOT EXISTS "platform_whatsapp_messages_link_id_idx" ON "platform_whatsapp_messages"("link_id");

CREATE INDEX IF NOT EXISTS "platform_whatsapp_messages_user_id_idx" ON "platform_whatsapp_messages"("user_id");

CREATE UNIQUE INDEX IF NOT EXISTS "platform_whatsapp_templates_name_language_key" ON "platform_whatsapp_templates"("name", "language");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_links_user_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_links" ADD CONSTRAINT "platform_whatsapp_links_user_id_fkey"
      FOREIGN KEY ("user_id")
      REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_link_codes_user_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_link_codes" ADD CONSTRAINT "platform_whatsapp_link_codes_user_id_fkey"
      FOREIGN KEY ("user_id")
      REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_link_codes_store_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_link_codes" ADD CONSTRAINT "platform_whatsapp_link_codes_store_id_fkey"
      FOREIGN KEY ("store_id")
      REFERENCES "stores"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_consents_user_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_consents" ADD CONSTRAINT "platform_whatsapp_consents_user_id_fkey"
      FOREIGN KEY ("user_id")
      REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_messages_link_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_messages" ADD CONSTRAINT "platform_whatsapp_messages_link_id_fkey"
      FOREIGN KEY ("link_id")
      REFERENCES "platform_whatsapp_links"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_messages_user_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_messages" ADD CONSTRAINT "platform_whatsapp_messages_user_id_fkey"
      FOREIGN KEY ("user_id")
      REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_messages_store_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_messages" ADD CONSTRAINT "platform_whatsapp_messages_store_id_fkey"
      FOREIGN KEY ("store_id")
      REFERENCES "stores"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_store_settings_store_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_store_settings" ADD CONSTRAINT "platform_whatsapp_store_settings_store_id_fkey"
      FOREIGN KEY ("store_id")
      REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_usage_store_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_usage" ADD CONSTRAINT "platform_whatsapp_usage_store_id_fkey"
      FOREIGN KEY ("store_id")
      REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "platform_whatsapp_preferences_user_id_idx" ON "platform_whatsapp_preferences"("user_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_preferences_store_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_preferences" ADD CONSTRAINT "platform_whatsapp_preferences_store_id_fkey"
      FOREIGN KEY ("store_id")
      REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_whatsapp_preferences_user_id_fkey') THEN
    ALTER TABLE "platform_whatsapp_preferences" ADD CONSTRAINT "platform_whatsapp_preferences_user_id_fkey"
      FOREIGN KEY ("user_id")
      REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
  END IF;
END $$;

-- Un celular activo por usuario y un usuario por celular o identidad de Meta.
-- Una fila cuyo usuario se borró no retiene el celular.
CREATE UNIQUE INDEX IF NOT EXISTS "platform_whatsapp_links_active_user_key" ON "platform_whatsapp_links"("user_id") WHERE "status" = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS "platform_whatsapp_links_active_phone_key" ON "platform_whatsapp_links"("phone") WHERE "status" = 'active' AND "user_id" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "platform_whatsapp_links_active_meta_user_key" ON "platform_whatsapp_links"("meta_user_id") WHERE "status" = 'active' AND "user_id" IS NOT NULL AND "meta_user_id" IS NOT NULL;
