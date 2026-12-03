-- Cuotas de IA T7 (review r1, P2-2) — estado `reversed` para recargas cuyo
-- pago fue anulado, reembolsado o contracargado después de acreditarse.
--
-- DATA IMPACT:
-- Tables affected: store_ai_topups (schema only: CHECK constraint widened)
-- Expected row changes: none (no row is written; existing values stay valid)
-- Destructive operations: none (the old CHECK is replaced by a strictly wider
--   one inside the same DO block; every value it allowed is still allowed)
-- FK/cascade risk: none
-- Idempotency: guarded by pg_constraint + pg_get_constraintdef
-- Approval: plan ODD cuotas-ia-planes aprobado por Rafael 2026-12-02 17:17;
--   corrección pedida en BRIEF-C-FIX1 (review C r1)

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'store_ai_topups_state_chk'
       AND pg_get_constraintdef(oid) NOT LIKE '%reversed%'
  ) THEN
    ALTER TABLE "store_ai_topups" DROP CONSTRAINT "store_ai_topups_state_chk";
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'store_ai_topups_state_chk'
  ) THEN
    ALTER TABLE "store_ai_topups"
      ADD CONSTRAINT "store_ai_topups_state_chk"
      CHECK ("state" IN ('pending', 'paid', 'failed', 'reversed'));
  END IF;
END $$;
