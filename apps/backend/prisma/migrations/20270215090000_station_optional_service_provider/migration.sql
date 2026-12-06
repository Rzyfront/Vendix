-- QUI-1167: a station can be used without a service and/or without a provider.
-- DATA IMPACT: none. Schema-only and additive:
--   * service_stations gets two booleans (default false = current behavior, no row changes).
--   * service_sessions.product_id becomes nullable (relaxes a constraint, no row changes).
-- Idempotent: safe to re-run.

ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "service_optional" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "provider_optional" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "service_sessions" ALTER COLUMN "product_id" DROP NOT NULL;
