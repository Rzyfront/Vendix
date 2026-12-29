-- QUI-1492 — DATA IMPACT: ninguna fila cambia. Un cupón por premio y sede.
-- CONCURRENTLY y solo en su archivo: no bloquea cupones mientras se crea.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "coupons_store_loyalty_reward_uq" ON "coupons" ("store_id", "loyalty_reward_id") WHERE "loyalty_reward_id" IS NOT NULL;
