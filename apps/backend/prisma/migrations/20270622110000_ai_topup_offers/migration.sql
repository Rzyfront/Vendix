-- QUI-1475 · Recargas de IA en tres tamaños, configurables por el superadministrador.
--
-- DATA IMPACT:
-- Tables affected: ai_topup_offers (NEW, 3 filas iniciales), store_ai_topups (4 columnas nuevas)
-- Expected row changes: las recargas ya compradas quedan con validity_days = 30 y
--   payment_method = 'card' (lo que fueron); su valor, tokens y vencimiento no cambian.
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: IF NOT EXISTS, guardas en pg_constraint y ON CONFLICT DO NOTHING
--   (volver a correrla nunca pisa un precio que ya cambió el superadministrador)

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "ai_topup_offers" (
    "id" SERIAL NOT NULL,
    "code" VARCHAR(32) NOT NULL,
    "name" VARCHAR(64) NOT NULL,
    "tokens" INTEGER NOT NULL,
    "price" DECIMAL(12,2) NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'COP',
    "validity_days" INTEGER NOT NULL DEFAULT 30,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ai_topup_offers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ai_topup_offers_code_key" ON "ai_topup_offers"("code");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ai_topup_offers_positive_chk'
  ) THEN
    ALTER TABLE "ai_topup_offers"
      ADD CONSTRAINT "ai_topup_offers_positive_chk"
      CHECK ("tokens" > 0 AND "price" > 0 AND "validity_days" > 0);
  END IF;
END $$;

INSERT INTO "ai_topup_offers" ("code", "name", "tokens", "price", "validity_days", "sort_order")
VALUES
  ('small',  'Pequeña',  40000000, 12000, 30, 1),
  ('medium', 'Mediana', 100000000, 25000, 30, 2),
  ('large',  'Grande',  250000000, 55000, 30, 3)
ON CONFLICT ("code") DO NOTHING;

-- Lo que se vendió en cada compra. tokens_purchased, amount y currency ya existían.
ALTER TABLE "store_ai_topups"
  ADD COLUMN IF NOT EXISTS "offer_code" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "validity_days" INTEGER NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS "payment_method" VARCHAR(16) NOT NULL DEFAULT 'card',
  ADD COLUMN IF NOT EXISTS "gateway_payment_method" VARCHAR(32);
