-- =============================================================================
-- QUI-1096 — order_items: unidad del precio al vender ("kg" en $25.000/kg)
-- -----------------------------------------------------------------------------
-- DATA IMPACT: none. Schema-only, additive.
--   * order_items -> ADD COLUMN price_unit_code_snapshot VARCHAR(20) NULL
--   * No row updates / deletes / truncates. Existing rows keep NULL and
--     reprint exactly as before (no price suffix).
--
-- Why:
--   A line weighed in "g" can be priced per "kg". The POS ticket prints
--   "300 g x $25.000/kg", but the reprint read the order and printed
--   "300 g x $25.000" because the order did not keep the price unit.
-- =============================================================================

ALTER TABLE "order_items"
  ADD COLUMN IF NOT EXISTS "price_unit_code_snapshot" VARCHAR(20);
