-- QUI-1168 — Proveedor que atiende servicios simultáneos.
-- DATA IMPACT:
-- Tables affected: service_providers (new column), service_allocations (new
--   column + the provider exclusion constraint recreated with one extra predicate).
-- Expected row changes: none. Both columns default to false, so every existing
--   provider and allocation keeps today's behaviour (no overlapping bookings).
-- Destructive operations: none. The constraint
--   "service_allocations_provider_no_overlap" is recreated with the same
--   columns plus `AND NOT "provider_concurrent"`; every row that satisfied it
--   still does (all existing rows are provider_concurrent = false).
-- FK/cascade risk: none.
-- Idempotency: columns use IF NOT EXISTS; the constraint is only recreated
--   while its definition does not mention provider_concurrent yet.
-- Approval: QUI-1168 (Rafael, 5 dic 2026): "una columna booleana default false es aceptable".

ALTER TABLE "service_providers"
  ADD COLUMN IF NOT EXISTS "allows_concurrent_services" BOOLEAN NOT NULL DEFAULT false;

-- Allocation taken by a provider that attends simultaneous services: it does
-- not take part in the provider no-overlap exclusion (the station one stays).
ALTER TABLE "service_allocations"
  ADD COLUMN IF NOT EXISTS "provider_concurrent" BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'service_allocations_provider_no_overlap'
      AND pg_get_constraintdef(oid) LIKE '%provider_concurrent%'
  ) THEN
    ALTER TABLE "service_allocations" DROP CONSTRAINT IF EXISTS "service_allocations_provider_no_overlap";
    ALTER TABLE "service_allocations" ADD CONSTRAINT "service_allocations_provider_no_overlap"
      EXCLUDE USING gist ("store_id" WITH =, "provider_id" WITH =, tstzrange("start_at", "end_at", '[)') WITH &&)
      WHERE ("provider_id" IS NOT NULL
        AND NOT "provider_concurrent"
        AND "state" IN ('held','payment_pending','confirmed','in_service'));
  END IF;
END $$;
