-- QUI-1257: usuario de WhatsApp de clientes y usuarios de la tienda, y con qué
-- identificador escribe un contacto que oculta su número.
--
--   store_users.whatsapp_username      usuario sin «@» y en minúsculas. Único por
--                                      tienda (índice en 20270406120100).
--   crm_conversations.wa_user_id       «business-scoped user ID» de Meta: a ese
--                                      identificador sí se le puede responder.
--   crm_conversations.contact_username usuario con el que escribe el contacto.
--
-- DATA IMPACT:
--   Tables affected: store_users (1 columna NUEVA nula), crm_conversations
--     (2 columnas NUEVAS nulas).
--   Expected row changes: 0. No DML. Sin backfill: las conversaciones que ya
--     existen toman los datos con el próximo mensaje del contacto.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: ninguna (no crea ni cambia FKs).
--   Locks: ADD COLUMN nula sin default (solo metadatos) bajo lock_timeout.
--   Idempotency: IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "store_users" ADD COLUMN IF NOT EXISTS "whatsapp_username" VARCHAR(35);

ALTER TABLE "crm_conversations"
  ADD COLUMN IF NOT EXISTS "wa_user_id" VARCHAR(160),
  ADD COLUMN IF NOT EXISTS "contact_username" VARCHAR(35);
