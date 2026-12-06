-- QUI-1167: a booking of a station marked service_optional may have no service.
-- DATA IMPACT: none. Schema-only and additive: bookings.product_id becomes nullable
-- (relaxes a constraint, no row changes). Every existing booking keeps its product.
-- Rollback note: once a booking without a service exists, SET NOT NULL would fail.
-- Idempotent: DROP NOT NULL is safe to re-run.

ALTER TABLE "bookings" ALTER COLUMN "product_id" DROP NOT NULL;
