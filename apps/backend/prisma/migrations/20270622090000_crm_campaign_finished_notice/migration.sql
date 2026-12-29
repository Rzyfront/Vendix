-- QUI-1482 · Aviso «terminó el envío de la campaña» para quien lo confirmó.
--
-- DATA IMPACT:
-- Tables affected: none (notification_type_enum: +1 valor).
-- Expected row changes: none.
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD VALUE IF NOT EXISTS.

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'crm_campaign_finished';
