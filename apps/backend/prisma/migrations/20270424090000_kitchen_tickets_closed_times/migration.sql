-- =============================================================================
-- QUI-1329 — kitchen_tickets: hora de entrega y de cancelación
-- -----------------------------------------------------------------------------
-- DATA IMPACT: none. Schema-only, additive.
--   * kitchen_tickets -> ADD COLUMN delivered_at TIMESTAMP(6) DEFAULT NULL
--   * kitchen_tickets -> ADD COLUMN cancelled_at TIMESTAMP(6) DEFAULT NULL
--   * Nullable, default NULL: metadata-only (no table rewrite).
--   * No row updates / deletes / truncates. Sin relleno a propósito: los
--     tickets anteriores quedan en NULL y el tablero muestra «—», no una hora
--     inventada a partir de `updated_at`.
--
-- Why:
--   La Pantalla de Cocina detiene el conteo en Listo, Entregado y Cancelado y
--   muestra el tiempo de preparación y el de entrega. Solo existía `ready_at`.
-- =============================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE "kitchen_tickets"
  ADD COLUMN IF NOT EXISTS "delivered_at" TIMESTAMP(6) DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS "cancelled_at" TIMESTAMP(6) DEFAULT NULL;
