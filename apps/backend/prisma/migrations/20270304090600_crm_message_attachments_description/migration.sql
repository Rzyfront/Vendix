-- QUI-1198 r10 H3 · Descripción del adjunto tal como salió.
--
-- crm_message_attachments.description guarda, al registrar el envío, qué
-- contiene de verdad un adjunto que la Bandeja describe (hoy: el ZIP de la
-- factura electrónica, que lleva o no el PDF según su peso). Nula en el resto
-- de adjuntos y en las filas anteriores: la Bandeja usa un texto genérico.
--
-- DATA IMPACT:
--   Tables affected: crm_message_attachments (solo esquema: 1 columna nueva
--     nula, sin DEFAULT ni reescritura de la tabla).
--   Expected row changes: 0. Sin backfill.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni CASCADE.
--   FK/cascade risk: ninguno.
--   Idempotency: ADD COLUMN IF NOT EXISTS.
--   Approval: plan ODD QUI-1198 (odd/tasks/bandeja-correos-enviados.md, D136).

-- Un ALTER TABLE espera ACCESS EXCLUSIVE: si una lectura larga retiene la
-- tabla, mejor fallar rápido que encolar los registros detrás.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "crm_message_attachments"
  ADD COLUMN IF NOT EXISTS "description" VARCHAR(160);
