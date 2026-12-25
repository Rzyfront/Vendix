-- QUI-1385: aviso «un cambio espera tu aprobación». En su propia migración
-- porque ADD VALUE no puede usarse en la transacción que lo crea.
--
-- DATA IMPACT:
--   Tables affected: ninguna (solo un valor de enum).
--   Expected row changes: ninguna.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno.
--   Idempotency: ADD VALUE IF NOT EXISTS.

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'mcp_change_approval';
