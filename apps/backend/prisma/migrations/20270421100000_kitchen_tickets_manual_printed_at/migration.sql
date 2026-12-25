-- =============================================================================
-- QUI-1333 — kitchen_tickets: marca de impresión MANUAL de la comanda
-- -----------------------------------------------------------------------------
-- DATA IMPACT: none. Schema-only, additive.
--   * kitchen_tickets -> ADD COLUMN manual_printed_at TIMESTAMP(6) DEFAULT NULL
--   * Nullable, default NULL: metadata-only (no table rewrite).
--   * No row updates / deletes / truncates. Existing rows read NULL (nunca
--     impresa a mano) and behave exactly as before.
--
-- Why:
--   Cocina híbrida: una cancelación parcial imprime la comanda de corrección
--   solo si la comanda original salió en papel. Hasta ahora solo se sabía de
--   la impresión automática (`auto_printed_at`); una comanda impresa con
--   «Imprimir comanda» quedaba sin hoja de corrección. Columna aparte para no
--   tocar el candado de idempotencia `auto_printed_at IS NULL` (QUI-1301).
-- =============================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE "kitchen_tickets"
  ADD COLUMN IF NOT EXISTS "manual_printed_at" TIMESTAMP(6) DEFAULT NULL;
