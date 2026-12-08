-- QUI-1198 r2 H1 · Respuestas entrantes: si el remitente quedó verificado.
--
-- crm_messages.sender_verified dice si SES autenticó el remitente de una
-- respuesta entrante (DMARC PASS, spam PASS) y si coincide con la dirección de
-- la conversación. Nulo en todo lo demás (salientes, otros canales y filas
-- anteriores): la Bandeja solo marca «Remitente no verificado» cuando es false.
--
-- DATA IMPACT:
--   Tables affected: crm_messages (solo esquema: 1 columna nueva nula, sin
--     DEFAULT ni reescritura de la tabla).
--   Expected row changes: 0. Sin backfill.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni CASCADE.
--   FK/cascade risk: ninguno.
--   Idempotency: ADD COLUMN IF NOT EXISTS.
--   Approval: plan ODD QUI-1198 (odd/tasks/bandeja-correos-enviados.md, D78).

-- Un ALTER TABLE espera ACCESS EXCLUSIVE: si una lectura larga retiene
-- crm_messages, mejor fallar rápido que encolar los envíos detrás.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "crm_messages"
  ADD COLUMN IF NOT EXISTS "sender_verified" BOOLEAN;
