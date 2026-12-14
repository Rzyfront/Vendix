-- QUI-1219: «Registrar llamada o actividad» desde el perfil del cliente. Una
-- actividad es una nota tipificada: crm_notes.kind distingue la nota simple
-- ('note') de una llamada, reunión, visita u otra actividad.
--
-- DATA IMPACT:
--   Tables affected: crm_notes (columna NUEVA kind VARCHAR(20) NOT NULL DEFAULT 'note').
--   Expected row changes: 0. No DML; las filas existentes leen el default 'note'.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: ninguno (sin FKs nuevas).
--   Locks: ADD COLUMN con default constante (solo metadatos, sin reescritura)
--     bajo lock_timeout. Sin índices nuevos.
--   Idempotency: ADD COLUMN IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "crm_notes" ADD COLUMN IF NOT EXISTS "kind" VARCHAR(20) NOT NULL DEFAULT 'note';
