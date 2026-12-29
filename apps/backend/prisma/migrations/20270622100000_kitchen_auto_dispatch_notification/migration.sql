-- QUI-1484: aviso de una comanda que no salió o de un pedido que no llegó solo a cocina.
--
-- DATA IMPACT:
--   Tables affected: ninguna (solo se agrega un valor al enum).
--   Expected row changes: 0.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno.
--   Idempotency: ADD VALUE IF NOT EXISTS.

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'kitchen_dispatch_failed';
