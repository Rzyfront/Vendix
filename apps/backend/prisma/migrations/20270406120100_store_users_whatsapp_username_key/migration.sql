-- QUI-1257: el usuario de WhatsApp es único por tienda. Parcial: la mayoría de
-- las personas no lo tiene. Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia. La columna acaba de crearse (toda nula), así
-- que no puede haber duplicados que impidan construirlo.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "store_users_store_id_whatsapp_username_key"; y volver a correr.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "store_users_store_id_whatsapp_username_key"
  ON "store_users" ("store_id", "whatsapp_username")
  WHERE "whatsapp_username" IS NOT NULL;
