-- =====================================================================
-- FQ5 · RQ5.4 (I-07): las tasas de ReteICA por mil (p. ej. 4,14 ‰ = 0,414 %
-- = 0,00414) no caben en DECIMAL(7,4) y se redondeaban a 0,0041.
--
-- DATA IMPACT:
--   Tables affected: withholding_concepts.rate, withholding_calculations.withholding_rate
--   Expected row changes: none (widening DECIMAL(7,4) -> DECIMAL(9,6) is lossless;
--     stored values keep their exact value)
--   Destructive operations: none
--   FK/cascade risk: none (no views or FKs depend on these columns)
--   Idempotency: ALTER COLUMN TYPE to the same type is a no-op on re-run
-- =====================================================================

ALTER TABLE "withholding_concepts" ALTER COLUMN "rate" TYPE DECIMAL(9, 6);
ALTER TABLE "withholding_calculations" ALTER COLUMN "withholding_rate" TYPE DECIMAL(9, 6);
