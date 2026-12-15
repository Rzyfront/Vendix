-- QUI-1254: la nota interna escrita en la Bandeja también queda como nota del
-- perfil del cliente (crm_notes), enlazada a su conversación y a su mensaje de
-- origen. source_message_id es único: una nota del chat = una nota del perfil.
--
-- DATA IMPACT:
--   Tables affected: crm_notes (2 columnas NUEVAS nulas: source_conversation_id,
--     source_message_id; 1 índice único y 1 índice nuevos; 2 FKs nuevas).
--   Expected row changes: 0. No DML. Sin backfill: las notas internas viejas
--     siguen saliendo en la línea de tiempo como mensajes de la Bandeja.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: ninguna FK con CASCADE. source_conversation_id ->
--     crm_conversations SET NULL; source_message_id -> crm_messages SET NULL
--     (si el mensaje o la conversación desaparecen, la nota del perfil queda
--     como nota normal, sin enlace).
--   Locks: ADD COLUMN nula (solo metadatos) bajo lock_timeout. crm_notes es una
--     tabla pequeña y no caliente; las columnas nuevas están en NULL, así que
--     la validación de las FKs y la construcción de los índices no recorren
--     datos con valor.
--   Idempotency: IF NOT EXISTS en columnas e índices; FKs protegidas con pg_constraint.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "crm_notes" ADD COLUMN IF NOT EXISTS "source_conversation_id" INTEGER;
ALTER TABLE "crm_notes" ADD COLUMN IF NOT EXISTS "source_message_id" INTEGER;

-- lock-audit-ok: crm_notes no es tabla caliente y las columnas nuevas están vacías.
CREATE UNIQUE INDEX IF NOT EXISTS "crm_notes_source_message_id_key" ON "crm_notes"("source_message_id");
-- lock-audit-ok: crm_notes no es tabla caliente y las columnas nuevas están vacías.
CREATE INDEX IF NOT EXISTS "crm_notes_source_conversation_id_idx" ON "crm_notes"("source_conversation_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_notes_source_conversation_id_fkey') THEN
    -- lock-audit-ok: columna nueva sin valores; la validación no recorre filas con dato.
    ALTER TABLE "crm_notes" ADD CONSTRAINT "crm_notes_source_conversation_id_fkey" FOREIGN KEY ("source_conversation_id") REFERENCES "crm_conversations"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_notes_source_message_id_fkey') THEN
    -- lock-audit-ok: columna nueva sin valores; la validación no recorre filas con dato.
    ALTER TABLE "crm_notes" ADD CONSTRAINT "crm_notes_source_message_id_fkey" FOREIGN KEY ("source_message_id") REFERENCES "crm_messages"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;
