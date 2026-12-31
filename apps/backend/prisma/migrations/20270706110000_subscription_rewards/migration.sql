-- QUI-1531 — Recompensas a tiendas con suscripción activa.
--
-- DATA IMPACT:
--   Tables affected: tabla nueva store_subscription_rewards (vacía);
--     store_subscriptions gana dos columnas opcionales (NULL).
--   Expected row changes: ninguna.
--   Destructive operations: none.
--   FK/cascade risk: FKs nuevas con RESTRICT o SET NULL; ningún CASCADE.
--   Hot tables: ninguna (store_subscriptions tiene una fila por tienda).
--   Idempotency: IF NOT EXISTS en todo; FK y CHECK con guarda.
--   DOWN (manual): ninguno necesario; sin el código nuevo nadie lee esto.

SET LOCAL lock_timeout = '5s';

-- Plan superior de regalo: aparte de plan_id y paid_plan_id, que son los que cobran.
ALTER TABLE "store_subscriptions"
  ADD COLUMN IF NOT EXISTS "reward_plan_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "reward_plan_until" TIMESTAMP(6);

CREATE INDEX IF NOT EXISTS "store_subscriptions_reward_plan_id_idx" ON "store_subscriptions" ("reward_plan_id");

CREATE TABLE IF NOT EXISTS "store_subscription_rewards" (
  "id" SERIAL PRIMARY KEY,
  "store_id" INTEGER NOT NULL,
  "store_subscription_id" INTEGER NOT NULL,
  "kind" VARCHAR(16) NOT NULL,
  "summary" VARCHAR(255) NOT NULL,
  "reason" VARCHAR(500) NOT NULL,
  "days" INTEGER,
  "plan_id" INTEGER,
  "topup_id" INTEGER,
  "valid_until" TIMESTAMP(6),
  "granted_by_user_id" INTEGER,
  "idempotency_key" VARCHAR(64) NOT NULL,
  "admin_email_status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "store_email_status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "whatsapp_status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "store_subscription_rewards_idempotency_key_key" ON "store_subscription_rewards" ("idempotency_key");
CREATE UNIQUE INDEX IF NOT EXISTS "store_subscription_rewards_topup_id_key" ON "store_subscription_rewards" ("topup_id");
CREATE INDEX IF NOT EXISTS "store_subscription_rewards_store_id_created_at_idx" ON "store_subscription_rewards" ("store_id", "created_at");
CREATE INDEX IF NOT EXISTS "store_subscription_rewards_created_at_idx" ON "store_subscription_rewards" ("created_at");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_subscriptions_reward_plan_id_fkey') THEN
    ALTER TABLE "store_subscriptions"
      ADD CONSTRAINT "store_subscriptions_reward_plan_id_fkey"
      FOREIGN KEY ("reward_plan_id") REFERENCES "subscription_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_subscription_rewards_store_id_fkey') THEN
    ALTER TABLE "store_subscription_rewards"
      ADD CONSTRAINT "store_subscription_rewards_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_subscription_rewards_store_subscription_id_fkey') THEN
    ALTER TABLE "store_subscription_rewards"
      ADD CONSTRAINT "store_subscription_rewards_store_subscription_id_fkey"
      FOREIGN KEY ("store_subscription_id") REFERENCES "store_subscriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_subscription_rewards_plan_id_fkey') THEN
    ALTER TABLE "store_subscription_rewards"
      ADD CONSTRAINT "store_subscription_rewards_plan_id_fkey"
      FOREIGN KEY ("plan_id") REFERENCES "subscription_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_subscription_rewards_topup_id_fkey') THEN
    ALTER TABLE "store_subscription_rewards"
      ADD CONSTRAINT "store_subscription_rewards_topup_id_fkey"
      FOREIGN KEY ("topup_id") REFERENCES "store_ai_topups"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_subscription_rewards_chk') THEN
    ALTER TABLE "store_subscription_rewards"
      ADD CONSTRAINT "store_subscription_rewards_chk"
      CHECK ("kind" IN ('ai_topup', 'plan_days', 'plan_upgrade') AND btrim("reason") <> '');
  END IF;
END $$;
