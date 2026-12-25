-- QUI-1380 · Canal de WhatsApp propio de Vendix: valores nuevos de enum.
--
-- DATA IMPACT:
--   Tables affected: ninguna. Tipos notification_channel_enum y
--   notification_type_enum (1 valor nuevo cada uno).
--   Expected row changes: 0. Sin DML.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno.
--   Idempotency: ADD VALUE IF NOT EXISTS. Nada usa los valores en esta misma
--   migración ni en la siguiente.

ALTER TYPE "notification_channel_enum" ADD VALUE IF NOT EXISTS 'vendix_whatsapp';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'vendix_whatsapp_limit_reached';
