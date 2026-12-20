-- =============================================================================
-- QUI-1301 — KDS híbrido: marca de comanda impresa automáticamente
-- -----------------------------------------------------------------------------
-- DATA IMPACT: none. Schema-only, additive.
--   * kitchen_tickets -> ADD COLUMN auto_printed_at TIMESTAMP(6) NULL
--   * No row updates / deletes / truncates. Existing rows keep NULL; physical
--     and virtual kitchens never read or write it.
--
-- Why:
--   In hybrid kitchen mode the paper ticket prints by itself on fire or when the
--   KDS moves it to «En preparación». `UPDATE … WHERE auto_printed_at IS NULL`
--   is the idempotency lock: a ticket prints by itself at most once, even with
--   double clicks, retries, several KDS screens or a revert to «En espera».
-- =============================================================================

ALTER TABLE "kitchen_tickets"
  ADD COLUMN IF NOT EXISTS "auto_printed_at" TIMESTAMP(6);
