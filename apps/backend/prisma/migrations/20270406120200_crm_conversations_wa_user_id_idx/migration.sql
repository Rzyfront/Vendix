-- QUI-1257: cada mensaje entrante sin número busca su conversación por el
-- identificador de Meta. Solo en su archivo: CONCURRENTLY no admite transacción.
--
-- DATA IMPACT: ninguna fila cambia.
-- Si la construcción se interrumpe, el índice queda INVALID: DROP INDEX
-- CONCURRENTLY "crm_conversations_store_id_wa_user_id_idx"; y volver a correr.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "crm_conversations_store_id_wa_user_id_idx"
  ON "crm_conversations" ("store_id", "wa_user_id");
