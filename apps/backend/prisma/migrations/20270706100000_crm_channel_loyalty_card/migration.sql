-- QUI-1492 — Canal «Tarjeta de fidelidad» en Campañas (migración 7 del plan de fidelidad).
--
-- DATA IMPACT:
--   Tables affected: none.
--   Enum changes: crm_message_channel_enum += 'loyalty_card'. Va sola en su
--     archivo: Postgres no deja usar un valor nuevo en la transacción que lo crea.
--   Expected row changes: none.
--   Destructive operations: none.
--   FK/cascade risk: none.
--   Idempotency: ADD VALUE IF NOT EXISTS.
--   Approval: plan de fidelidad aprobado (§15, migración 7).

SET LOCAL lock_timeout = '5s';

ALTER TYPE "crm_message_channel_enum" ADD VALUE IF NOT EXISTS 'loyalty_card';
