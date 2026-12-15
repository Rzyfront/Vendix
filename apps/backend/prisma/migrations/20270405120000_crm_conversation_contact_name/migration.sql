-- QUI-1256: nombre de perfil del contacto de una conversación de la Bandeja
-- (WhatsApp lo envía con cada mensaje). Solo precarga «Crear cliente» desde la
-- conversación; nunca identifica al cliente ni reemplaza su nombre.
--
-- DATA IMPACT:
--   Tables affected: crm_conversations (1 columna NUEVA nula: contact_name).
--   Expected row changes: 0. No DML. Sin backfill: las conversaciones que ya
--     existen toman el nombre con el próximo mensaje del contacto.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: ninguna (no crea ni cambia FKs).
--   Locks: ADD COLUMN nula sin default (solo metadatos) bajo lock_timeout.
--   Idempotency: IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "crm_conversations" ADD COLUMN IF NOT EXISTS "contact_name" VARCHAR(160);
