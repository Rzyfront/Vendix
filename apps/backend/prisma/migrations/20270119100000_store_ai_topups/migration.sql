-- Cuotas de IA T7 — recarga paga de tokens (R10, R18, R23, R28).
--
-- DATA IMPACT:
-- Tables affected: store_ai_topups (NEW, empty)
-- Expected row changes: none (additive: new table, indexes, constraints)
-- Destructive operations: none
-- FK/cascade risk: store_ai_topups.store_id -> stores.id ON DELETE RESTRICT
--   (money records never vanish with a store; no cascade)
-- Idempotency: IF NOT EXISTS / pg_constraint guards on every statement
-- Approval: plan ODD cuotas-ia-planes aprobado por Rafael 2026-12-02 17:17

CREATE TABLE IF NOT EXISTS "store_ai_topups" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "store_subscription_id" INTEGER,
    "tokens_purchased" INTEGER NOT NULL,
    "tokens_used" INTEGER NOT NULL DEFAULT 0,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'COP',
    "state" VARCHAR(16) NOT NULL DEFAULT 'pending',
    "idempotency_key" VARCHAR(128) NOT NULL,
    "reference" VARCHAR(128) NOT NULL,
    "gateway_transaction_id" VARCHAR(64),
    "payment_method_id" INTEGER,
    "failure_reason" TEXT,
    "purchased_at" TIMESTAMP(6),
    "expires_at" TIMESTAMP(6),
    "metadata" JSONB,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "store_ai_topups_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "store_ai_topups_reference_key"
    ON "store_ai_topups"("reference");

CREATE UNIQUE INDEX IF NOT EXISTS "store_ai_topups_store_id_idempotency_key_key"
    ON "store_ai_topups"("store_id", "idempotency_key");

CREATE INDEX IF NOT EXISTS "store_ai_topups_store_id_state_expires_at_idx"
    ON "store_ai_topups"("store_id", "state", "expires_at");

-- At most ONE pending top-up per store: a double click (or two tabs) can never
-- open two charges at once. Partial index, not expressible in schema.prisma.
CREATE UNIQUE INDEX IF NOT EXISTS "store_ai_topups_one_pending_per_store"
    ON "store_ai_topups"("store_id") WHERE "state" = 'pending';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'store_ai_topups_store_id_fkey'
  ) THEN
    ALTER TABLE "store_ai_topups"
      ADD CONSTRAINT "store_ai_topups_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  -- Never a negative balance and never more used than bought.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'store_ai_topups_tokens_used_chk'
  ) THEN
    ALTER TABLE "store_ai_topups"
      ADD CONSTRAINT "store_ai_topups_tokens_used_chk"
      CHECK ("tokens_used" >= 0 AND "tokens_used" <= "tokens_purchased");
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'store_ai_topups_state_chk'
  ) THEN
    ALTER TABLE "store_ai_topups"
      ADD CONSTRAINT "store_ai_topups_state_chk"
      CHECK ("state" IN ('pending', 'paid', 'failed'));
  END IF;
END $$;
