-- QUI-1376: recaudo combinado de una parada (parte en efectivo, parte en
-- transferencia o tarjeta). NULL = un solo medio, el de `payment_method`.
-- DATA IMPACT: none (additive nullable column).
SET LOCAL lock_timeout = '5s';

ALTER TABLE "dispatch_route_stops"
  ADD COLUMN IF NOT EXISTS "payment_breakdown" JSONB;
