-- QUI-1492 · Tarjeta de fidelidad: configuración, tarjetas, libro de sellos y premios.
--
-- DATA IMPACT:
--   Tables affected: solo tablas nuevas (store_loyalty_settings y loyalty_*).
--   Expected row changes: ninguna; las tablas nacen vacías.
--   Destructive operations: ninguna.
--   FK/cascade risk: llaves hacia stores, organizations y users en RESTRICT.
--   Idempotency: IF NOT EXISTS y guardas por catálogo; se puede correr dos veces.
-- Todo nace apagado: sin fila en store_loyalty_settings la tienda no la tiene.
-- Las llaves hacia órdenes, productos y saldo a favor van en archivos aparte para
-- no retener a la vez dos tablas que escribe cada venta.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "store_loyalty_settings" (
    "store_id" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "blocked" BOOLEAN NOT NULL DEFAULT false,
    "offer_on_store_qr" BOOLEAN NOT NULL DEFAULT true,
    "offer_after_checkout" BOOLEAN NOT NULL DEFAULT true,
    "offer_own_qr" BOOLEAN NOT NULL DEFAULT true,
    "redeem_requires_card" BOOLEAN NOT NULL DEFAULT false,
    "qr_url" VARCHAR(500),
    "qr_generated_at" TIMESTAMPTZ(6),
    "updated_by" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "store_loyalty_settings_pkey" PRIMARY KEY ("store_id")
);

CREATE TABLE IF NOT EXISTS "loyalty_programs" (
    "id" SERIAL NOT NULL,
    "public_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" INTEGER NOT NULL,
    "owner_store_id" INTEGER NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
    "current_version_id" INTEGER,
    "card_title" VARCHAR(40),
    "bg_color" VARCHAR(9),
    "fg_color" VARCHAR(9),
    "accent_color" VARCHAR(9),
    "logo_s3_key" VARCHAR(500),
    "icon" VARCHAR(60),
    "starts_at" TIMESTAMPTZ(6),
    "ends_at" TIMESTAMPTZ(6),
    "created_by" INTEGER,
    "updated_by" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "loyalty_programs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_programs_status_check" CHECK ("status" IN ('draft', 'active', 'paused', 'ended'))
);

CREATE TABLE IF NOT EXISTS "loyalty_program_versions" (
    "id" SERIAL NOT NULL,
    "program_id" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "earn_mode" VARCHAR(20) NOT NULL,
    "min_purchase" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "amount_per_stamp" DECIMAL(12,2),
    "max_stamps_per_sale" INTEGER NOT NULL DEFAULT 1,
    "stamps_required" INTEGER NOT NULL,
    "welcome_stamps" INTEGER NOT NULL DEFAULT 0,
    "cooldown_minutes" INTEGER NOT NULL DEFAULT 0,
    "inactivity_months" INTEGER,
    "reward_type" VARCHAR(20) NOT NULL,
    "reward_product_id" INTEGER,
    "reward_variant_id" INTEGER,
    "reward_value" DECIMAL(12,2),
    "reward_max_discount" DECIMAL(12,2),
    "claim_days" INTEGER NOT NULL,
    "on_complete" VARCHAR(20) NOT NULL DEFAULT 'restart',
    "terms_text" TEXT,
    "created_by" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "loyalty_program_versions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_program_versions_earn_mode_check" CHECK ("earn_mode" IN ('purchase', 'amount', 'product')),
    CONSTRAINT "loyalty_program_versions_reward_type_check" CHECK ("reward_type" IN ('product', 'percent', 'fixed', 'store_credit')),
    CONSTRAINT "loyalty_program_versions_on_complete_check" CHECK ("on_complete" IN ('restart', 'stop')),
    CONSTRAINT "loyalty_program_versions_stamps_required_check" CHECK ("stamps_required" BETWEEN 3 AND 20),
    CONSTRAINT "loyalty_program_versions_welcome_stamps_check" CHECK ("welcome_stamps" BETWEEN 0 AND 3 AND "welcome_stamps" <= "stamps_required" - 2),
    CONSTRAINT "loyalty_program_versions_claim_days_check" CHECK ("claim_days" BETWEEN 1 AND 365),
    CONSTRAINT "loyalty_program_versions_limits_check" CHECK ("min_purchase" >= 0 AND "max_stamps_per_sale" >= 1 AND "cooldown_minutes" >= 0 AND "inactivity_months" >= 1),
    CONSTRAINT "loyalty_program_versions_amounts_check" CHECK ("amount_per_stamp" > 0 AND "reward_value" > 0 AND "reward_max_discount" > 0)
);

CREATE TABLE IF NOT EXISTS "loyalty_program_items" (
    "id" SERIAL NOT NULL,
    "version_id" INTEGER NOT NULL,
    "product_id" INTEGER,
    "category_id" INTEGER,

    CONSTRAINT "loyalty_program_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_program_items_target_check" CHECK (num_nonnulls("product_id", "category_id") = 1)
);

CREATE TABLE IF NOT EXISTS "loyalty_program_stores" (
    "program_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "joined_by" INTEGER,
    "joined_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "left_at" TIMESTAMPTZ(6),

    CONSTRAINT "loyalty_program_stores_pkey" PRIMARY KEY ("program_id","store_id")
);

CREATE TABLE IF NOT EXISTS "loyalty_program_store_items" (
    "id" SERIAL NOT NULL,
    "version_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "role" VARCHAR(10) NOT NULL,
    "product_id" INTEGER NOT NULL,
    "variant_id" INTEGER,

    CONSTRAINT "loyalty_program_store_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_program_store_items_role_check" CHECK ("role" IN ('earn', 'reward'))
);

CREATE TABLE IF NOT EXISTS "loyalty_accounts" (
    "id" SERIAL NOT NULL,
    "public_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" INTEGER NOT NULL,
    "program_id" INTEGER NOT NULL,
    "customer_id" INTEGER NOT NULL,
    "phone_key" CHAR(64),
    "status" VARCHAR(20) NOT NULL DEFAULT 'active',
    "cycle_no" INTEGER NOT NULL DEFAULT 1,
    "cycle_version_id" INTEGER NOT NULL,
    "stamps_balance" INTEGER NOT NULL DEFAULT 0,
    "last_earned_at" TIMESTAMPTZ(6),
    "terms_accepted_at" TIMESTAMPTZ(6),
    "terms_version" VARCHAR(20),
    "terms_source" VARCHAR(20),
    "notices_enabled" BOOLEAN NOT NULL DEFAULT true,
    "enrolled_store_id" INTEGER NOT NULL,
    "closed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "loyalty_accounts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_accounts_status_check" CHECK ("status" IN ('active', 'blocked', 'closed'))
);

CREATE TABLE IF NOT EXISTS "loyalty_cards" (
    "id" SERIAL NOT NULL,
    "public_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "account_id" INTEGER NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "token_enc" TEXT NOT NULL,
    "scan_code" VARCHAR(24) NOT NULL,
    "link_status" VARCHAR(20) NOT NULL DEFAULT 'new',
    "confirmed_by" INTEGER,
    "confirmed_at" TIMESTAMPTZ(6),
    "confirmed_how" VARCHAR(20),
    "created_via" VARCHAR(20) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ(6),

    CONSTRAINT "loyalty_cards_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_cards_link_status_check" CHECK ("link_status" IN ('new', 'unconfirmed', 'confirmed', 'revoked')),
    CONSTRAINT "loyalty_cards_created_via_check" CHECK ("created_via" IN ('store_qr', 'table_qr', 'own_qr', 'checkout', 'pos'))
);

CREATE TABLE IF NOT EXISTS "loyalty_card_orders" (
    "card_id" INTEGER NOT NULL,
    "order_id" INTEGER NOT NULL,

    CONSTRAINT "loyalty_card_orders_pkey" PRIMARY KEY ("card_id","order_id")
);

CREATE TABLE IF NOT EXISTS "loyalty_rewards" (
    "id" SERIAL NOT NULL,
    "public_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" INTEGER NOT NULL,
    "account_id" INTEGER NOT NULL,
    "program_version_id" INTEGER NOT NULL,
    "cycle_no" INTEGER NOT NULL,
    "source" VARCHAR(20) NOT NULL,
    "benefit_id" INTEGER,
    "earned_store_id" INTEGER NOT NULL,
    "earned_source_type" VARCHAR(20),
    "earned_source_id" INTEGER,
    "reward_type" VARCHAR(20) NOT NULL,
    "product_id" INTEGER,
    "variant_id" INTEGER,
    "product_name" VARCHAR(255),
    "reward_value" DECIMAL(12,2),
    "max_discount" DECIMAL(12,2),
    "fallback_value" DECIMAL(12,2),
    "status" VARCHAR(20) NOT NULL DEFAULT 'available',
    "expires_at" TIMESTAMPTZ(6),
    "reserved_at" TIMESTAMPTZ(6),
    "order_id" INTEGER,
    "used_store_id" INTEGER,
    "used_at" TIMESTAMPTZ(6),
    "used_by" INTEGER,
    "discount_gross" DECIMAL(12,2),
    "cost_amount" DECIMAL(12,2),
    "wallet_transaction_id" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "loyalty_rewards_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_rewards_source_check" CHECK ("source" IN ('cycle', 'campaign', 'manual')),
    CONSTRAINT "loyalty_rewards_reward_type_check" CHECK ("reward_type" IN ('product', 'percent', 'fixed', 'store_credit')),
    CONSTRAINT "loyalty_rewards_status_check" CHECK ("status" IN ('available', 'reserved', 'used', 'expired', 'voided', 'credited'))
);

CREATE TABLE IF NOT EXISTS "loyalty_ledger" (
    "id" BIGSERIAL NOT NULL,
    "account_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "cycle_no" INTEGER NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "stamps" INTEGER NOT NULL,
    "source_type" VARCHAR(20) NOT NULL,
    "source_id" INTEGER,
    "source_seq" INTEGER NOT NULL DEFAULT 0,
    "reward_id" INTEGER,
    "benefit_id" INTEGER,
    "reason" VARCHAR(200),
    "actor_user_id" INTEGER,
    "idempotency_key" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "loyalty_ledger_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_ledger_kind_check" CHECK ("kind" IN ('welcome', 'purchase', 'reversal', 'complete', 'reward_void', 'manual', 'expire', 'campaign_close')),
    CONSTRAINT "loyalty_ledger_source_type_check" CHECK ("source_type" IN ('order', 'layaway', 'reward', 'manual', 'system')),
    CONSTRAINT "loyalty_ledger_source_id_check" CHECK ("source_type" NOT IN ('order', 'layaway') OR "source_id" IS NOT NULL),
    CONSTRAINT "loyalty_ledger_stamps_check" CHECK ("stamps" <> 0)
);

CREATE TABLE IF NOT EXISTS "loyalty_evaluations" (
    "id" SERIAL NOT NULL,
    "source_type" VARCHAR(20) NOT NULL,
    "source_id" INTEGER NOT NULL,
    "store_id" INTEGER NOT NULL,
    "account_id" INTEGER,
    "status" VARCHAR(20) NOT NULL,
    "reason_code" VARCHAR(40),
    "qualifying_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "desired_stamps" INTEGER NOT NULL DEFAULT 0,
    "net_stamps" INTEGER NOT NULL DEFAULT 0,
    "paid_at" TIMESTAMPTZ(6),
    "customer_id_at_payment" INTEGER,
    "evaluated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "loyalty_evaluations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "loyalty_evaluations_source_type_check" CHECK ("source_type" IN ('order', 'layaway')),
    CONSTRAINT "loyalty_evaluations_status_check" CHECK ("status" IN ('done', 'skipped'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_programs_public_id_key" ON "loyalty_programs"("public_id");
CREATE INDEX IF NOT EXISTS "loyalty_programs_organization_id_status_idx" ON "loyalty_programs"("organization_id", "status");
CREATE INDEX IF NOT EXISTS "loyalty_programs_owner_store_id_idx" ON "loyalty_programs"("owner_store_id");
CREATE INDEX IF NOT EXISTS "loyalty_programs_current_version_id_idx" ON "loyalty_programs"("current_version_id");
CREATE INDEX IF NOT EXISTS "loyalty_program_versions_reward_product_id_idx" ON "loyalty_program_versions"("reward_product_id");
CREATE INDEX IF NOT EXISTS "loyalty_program_versions_reward_variant_id_idx" ON "loyalty_program_versions"("reward_variant_id");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_program_versions_program_id_version_key" ON "loyalty_program_versions"("program_id", "version");
CREATE INDEX IF NOT EXISTS "loyalty_program_items_version_id_idx" ON "loyalty_program_items"("version_id");
CREATE INDEX IF NOT EXISTS "loyalty_program_items_product_id_idx" ON "loyalty_program_items"("product_id");
CREATE INDEX IF NOT EXISTS "loyalty_program_items_category_id_idx" ON "loyalty_program_items"("category_id");
CREATE INDEX IF NOT EXISTS "loyalty_program_stores_store_id_idx" ON "loyalty_program_stores"("store_id");
CREATE INDEX IF NOT EXISTS "loyalty_program_store_items_version_id_store_id_idx" ON "loyalty_program_store_items"("version_id", "store_id");
CREATE INDEX IF NOT EXISTS "loyalty_program_store_items_store_id_idx" ON "loyalty_program_store_items"("store_id");
CREATE INDEX IF NOT EXISTS "loyalty_program_store_items_product_id_idx" ON "loyalty_program_store_items"("product_id");
CREATE INDEX IF NOT EXISTS "loyalty_program_store_items_variant_id_idx" ON "loyalty_program_store_items"("variant_id");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_accounts_public_id_key" ON "loyalty_accounts"("public_id");
CREATE INDEX IF NOT EXISTS "loyalty_accounts_program_id_status_stamps_balance_idx" ON "loyalty_accounts"("program_id", "status", "stamps_balance");
CREATE INDEX IF NOT EXISTS "loyalty_accounts_program_id_last_earned_at_idx" ON "loyalty_accounts"("program_id", "last_earned_at");
CREATE INDEX IF NOT EXISTS "loyalty_accounts_customer_id_idx" ON "loyalty_accounts"("customer_id");
CREATE INDEX IF NOT EXISTS "loyalty_accounts_organization_id_idx" ON "loyalty_accounts"("organization_id");
CREATE INDEX IF NOT EXISTS "loyalty_accounts_cycle_version_id_idx" ON "loyalty_accounts"("cycle_version_id");
CREATE INDEX IF NOT EXISTS "loyalty_accounts_enrolled_store_id_idx" ON "loyalty_accounts"("enrolled_store_id");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_accounts_program_id_customer_id_key" ON "loyalty_accounts"("program_id", "customer_id");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_cards_public_id_key" ON "loyalty_cards"("public_id");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_cards_token_hash_key" ON "loyalty_cards"("token_hash");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_cards_scan_code_key" ON "loyalty_cards"("scan_code");
CREATE INDEX IF NOT EXISTS "loyalty_cards_account_id_idx" ON "loyalty_cards"("account_id");
CREATE INDEX IF NOT EXISTS "loyalty_card_orders_order_id_idx" ON "loyalty_card_orders"("order_id");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_rewards_public_id_key" ON "loyalty_rewards"("public_id");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_rewards_wallet_transaction_id_key" ON "loyalty_rewards"("wallet_transaction_id");
CREATE INDEX IF NOT EXISTS "loyalty_rewards_account_id_status_idx" ON "loyalty_rewards"("account_id", "status");
CREATE INDEX IF NOT EXISTS "loyalty_rewards_status_expires_at_idx" ON "loyalty_rewards"("status", "expires_at");
CREATE INDEX IF NOT EXISTS "loyalty_rewards_order_id_idx" ON "loyalty_rewards"("order_id");
CREATE INDEX IF NOT EXISTS "loyalty_rewards_organization_id_idx" ON "loyalty_rewards"("organization_id");
CREATE INDEX IF NOT EXISTS "loyalty_rewards_program_version_id_idx" ON "loyalty_rewards"("program_version_id");
CREATE INDEX IF NOT EXISTS "loyalty_rewards_benefit_id_idx" ON "loyalty_rewards"("benefit_id");
CREATE INDEX IF NOT EXISTS "loyalty_rewards_earned_store_id_idx" ON "loyalty_rewards"("earned_store_id");
CREATE INDEX IF NOT EXISTS "loyalty_rewards_used_store_id_idx" ON "loyalty_rewards"("used_store_id");
CREATE INDEX IF NOT EXISTS "loyalty_rewards_product_id_idx" ON "loyalty_rewards"("product_id");
CREATE INDEX IF NOT EXISTS "loyalty_rewards_variant_id_idx" ON "loyalty_rewards"("variant_id");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_ledger_idempotency_key_key" ON "loyalty_ledger"("idempotency_key");
CREATE INDEX IF NOT EXISTS "loyalty_ledger_account_id_id_idx" ON "loyalty_ledger"("account_id", "id");
CREATE INDEX IF NOT EXISTS "loyalty_ledger_organization_id_idx" ON "loyalty_ledger"("organization_id");
CREATE INDEX IF NOT EXISTS "loyalty_ledger_store_id_idx" ON "loyalty_ledger"("store_id");
CREATE INDEX IF NOT EXISTS "loyalty_ledger_reward_id_idx" ON "loyalty_ledger"("reward_id");
CREATE INDEX IF NOT EXISTS "loyalty_ledger_benefit_id_idx" ON "loyalty_ledger"("benefit_id");
CREATE INDEX IF NOT EXISTS "loyalty_evaluations_account_id_paid_at_idx" ON "loyalty_evaluations"("account_id", "paid_at");
CREATE INDEX IF NOT EXISTS "loyalty_evaluations_store_id_evaluated_at_idx" ON "loyalty_evaluations"("store_id", "evaluated_at");
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_evaluations_source_type_source_id_key" ON "loyalty_evaluations"("source_type", "source_id");

-- Prisma no modela índices parciales ni por expresión.
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_program_items_version_product_uq"
  ON "loyalty_program_items" ("version_id", "product_id") WHERE "product_id" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_program_items_version_category_uq"
  ON "loyalty_program_items" ("version_id", "category_id") WHERE "category_id" IS NOT NULL;
-- Una sede tiene un solo programa a la vez.
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_program_stores_active_store_uq"
  ON "loyalty_program_stores" ("store_id") WHERE "active";
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_program_store_items_scope_uq"
  ON "loyalty_program_store_items" ("version_id", "store_id", "role", "product_id", COALESCE("variant_id", 0));
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_program_store_items_reward_uq"
  ON "loyalty_program_store_items" ("version_id", "store_id") WHERE "role" = 'reward';
-- Un celular, una tarjeta sin cerrar por programa.
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_accounts_program_phone_uq"
  ON "loyalty_accounts" ("program_id", "phone_key") WHERE "status" <> 'closed' AND "phone_key" IS NOT NULL;
-- Una venta no escribe dos veces la misma secuencia.
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_ledger_source_uq"
  ON "loyalty_ledger" ("source_type", "source_id", "source_seq") WHERE "source_type" IN ('order', 'layaway');
-- Un premio vigente por ciclo de la tarjeta.
CREATE UNIQUE INDEX IF NOT EXISTS "loyalty_rewards_account_cycle_uq"
  ON "loyalty_rewards" ("account_id", "cycle_no") WHERE "source" = 'cycle' AND "status" <> 'voided';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_loyalty_settings_store_id_fkey') THEN
    ALTER TABLE "store_loyalty_settings"
      ADD CONSTRAINT "store_loyalty_settings_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_programs_organization_id_fkey') THEN
    ALTER TABLE "loyalty_programs"
      ADD CONSTRAINT "loyalty_programs_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_programs_owner_store_id_fkey') THEN
    ALTER TABLE "loyalty_programs"
      ADD CONSTRAINT "loyalty_programs_owner_store_id_fkey"
      FOREIGN KEY ("owner_store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_programs_current_version_id_fkey') THEN
    ALTER TABLE "loyalty_programs"
      ADD CONSTRAINT "loyalty_programs_current_version_id_fkey"
      FOREIGN KEY ("current_version_id") REFERENCES "loyalty_program_versions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_program_versions_program_id_fkey') THEN
    ALTER TABLE "loyalty_program_versions"
      ADD CONSTRAINT "loyalty_program_versions_program_id_fkey"
      FOREIGN KEY ("program_id") REFERENCES "loyalty_programs"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_program_items_version_id_fkey') THEN
    ALTER TABLE "loyalty_program_items"
      ADD CONSTRAINT "loyalty_program_items_version_id_fkey"
      FOREIGN KEY ("version_id") REFERENCES "loyalty_program_versions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_program_stores_program_id_fkey') THEN
    ALTER TABLE "loyalty_program_stores"
      ADD CONSTRAINT "loyalty_program_stores_program_id_fkey"
      FOREIGN KEY ("program_id") REFERENCES "loyalty_programs"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_program_stores_store_id_fkey') THEN
    ALTER TABLE "loyalty_program_stores"
      ADD CONSTRAINT "loyalty_program_stores_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_program_store_items_version_id_fkey') THEN
    ALTER TABLE "loyalty_program_store_items"
      ADD CONSTRAINT "loyalty_program_store_items_version_id_fkey"
      FOREIGN KEY ("version_id") REFERENCES "loyalty_program_versions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_program_store_items_store_id_fkey') THEN
    ALTER TABLE "loyalty_program_store_items"
      ADD CONSTRAINT "loyalty_program_store_items_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_accounts_organization_id_fkey') THEN
    ALTER TABLE "loyalty_accounts"
      ADD CONSTRAINT "loyalty_accounts_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_accounts_program_id_fkey') THEN
    ALTER TABLE "loyalty_accounts"
      ADD CONSTRAINT "loyalty_accounts_program_id_fkey"
      FOREIGN KEY ("program_id") REFERENCES "loyalty_programs"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_accounts_customer_id_fkey') THEN
    ALTER TABLE "loyalty_accounts"
      ADD CONSTRAINT "loyalty_accounts_customer_id_fkey"
      FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_accounts_cycle_version_id_fkey') THEN
    ALTER TABLE "loyalty_accounts"
      ADD CONSTRAINT "loyalty_accounts_cycle_version_id_fkey"
      FOREIGN KEY ("cycle_version_id") REFERENCES "loyalty_program_versions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_accounts_enrolled_store_id_fkey') THEN
    ALTER TABLE "loyalty_accounts"
      ADD CONSTRAINT "loyalty_accounts_enrolled_store_id_fkey"
      FOREIGN KEY ("enrolled_store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_cards_account_id_fkey') THEN
    ALTER TABLE "loyalty_cards"
      ADD CONSTRAINT "loyalty_cards_account_id_fkey"
      FOREIGN KEY ("account_id") REFERENCES "loyalty_accounts"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_card_orders_card_id_fkey') THEN
    ALTER TABLE "loyalty_card_orders"
      ADD CONSTRAINT "loyalty_card_orders_card_id_fkey"
      FOREIGN KEY ("card_id") REFERENCES "loyalty_cards"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_ledger_account_id_fkey') THEN
    ALTER TABLE "loyalty_ledger"
      ADD CONSTRAINT "loyalty_ledger_account_id_fkey"
      FOREIGN KEY ("account_id") REFERENCES "loyalty_accounts"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_ledger_organization_id_fkey') THEN
    ALTER TABLE "loyalty_ledger"
      ADD CONSTRAINT "loyalty_ledger_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_ledger_store_id_fkey') THEN
    ALTER TABLE "loyalty_ledger"
      ADD CONSTRAINT "loyalty_ledger_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_ledger_reward_id_fkey') THEN
    ALTER TABLE "loyalty_ledger"
      ADD CONSTRAINT "loyalty_ledger_reward_id_fkey"
      FOREIGN KEY ("reward_id") REFERENCES "loyalty_rewards"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_evaluations_store_id_fkey') THEN
    ALTER TABLE "loyalty_evaluations"
      ADD CONSTRAINT "loyalty_evaluations_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_evaluations_account_id_fkey') THEN
    ALTER TABLE "loyalty_evaluations"
      ADD CONSTRAINT "loyalty_evaluations_account_id_fkey"
      FOREIGN KEY ("account_id") REFERENCES "loyalty_accounts"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_rewards_organization_id_fkey') THEN
    ALTER TABLE "loyalty_rewards"
      ADD CONSTRAINT "loyalty_rewards_organization_id_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_rewards_account_id_fkey') THEN
    ALTER TABLE "loyalty_rewards"
      ADD CONSTRAINT "loyalty_rewards_account_id_fkey"
      FOREIGN KEY ("account_id") REFERENCES "loyalty_accounts"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_rewards_program_version_id_fkey') THEN
    ALTER TABLE "loyalty_rewards"
      ADD CONSTRAINT "loyalty_rewards_program_version_id_fkey"
      FOREIGN KEY ("program_version_id") REFERENCES "loyalty_program_versions"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_rewards_earned_store_id_fkey') THEN
    ALTER TABLE "loyalty_rewards"
      ADD CONSTRAINT "loyalty_rewards_earned_store_id_fkey"
      FOREIGN KEY ("earned_store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_rewards_used_store_id_fkey') THEN
    ALTER TABLE "loyalty_rewards"
      ADD CONSTRAINT "loyalty_rewards_used_store_id_fkey"
      FOREIGN KEY ("used_store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- El libro solo se agrega: corregir es escribir otro movimiento.
CREATE OR REPLACE FUNCTION "loyalty_ledger_block_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'loyalty_ledger is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'P0001';
END;
$$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'loyalty_ledger_append_only' AND tgrelid = '"loyalty_ledger"'::regclass
  ) THEN
    CREATE TRIGGER "loyalty_ledger_append_only"
      BEFORE UPDATE OR DELETE ON "loyalty_ledger"
      FOR EACH ROW EXECUTE FUNCTION "loyalty_ledger_block_mutation"();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'loyalty_ledger_no_truncate' AND tgrelid = '"loyalty_ledger"'::regclass
  ) THEN
    CREATE TRIGGER "loyalty_ledger_no_truncate"
      BEFORE TRUNCATE ON "loyalty_ledger"
      FOR EACH STATEMENT EXECUTE FUNCTION "loyalty_ledger_block_mutation"();
  END IF;
END $$;
