-- =============================================================================
-- QUI-1333 — kitchen_ticket_items: unidades canceladas de una comanda viva
-- -----------------------------------------------------------------------------
-- DATA IMPACT: none. Schema-only, additive.
--   * kitchen_ticket_items -> ADD COLUMN cancelled_quantity INTEGER NOT NULL DEFAULT 0
--   * Constant default: metadata-only in PostgreSQL 11+ (no table rewrite).
--   * No row updates / deletes / truncates. Existing rows read 0 (nothing
--     cancelled) and the KDS / comanda render exactly as before.
--
-- Why:
--   Cancelling only some units of an order line (4 dishes → cancel 2) lowers
--   the live kitchen row's `quantity`; the cook must still see that 2 were
--   cancelled («−2 canceladas») on the board and on the correction comanda.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE "kitchen_ticket_items"
  ADD COLUMN IF NOT EXISTS "cancelled_quantity" INTEGER NOT NULL DEFAULT 0;
