-- QUI-1517: mensajes editados en WhatsApp. `body` guarda el texto corregido;
-- estas columnas, cuándo se editó y qué decía antes.
--
-- DATA IMPACT:
--   Tables affected: crm_messages (2 columnas NUEVAS nulas: edited_at y
--     body_before_edit).
--   Expected row changes: 0. No DML. Sin backfill.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: ninguna (no crea ni cambia FKs).
--   Locks: ADD COLUMN nula sin default (solo metadatos) bajo lock_timeout.
--   Idempotency: IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "crm_messages"
  ADD COLUMN IF NOT EXISTS "edited_at" TIMESTAMP(6),
  ADD COLUMN IF NOT EXISTS "body_before_edit" TEXT;
