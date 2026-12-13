-- QUI-1198 · Bandeja con todos los correos enviados (P1): índice para FK de reenvío (crm_messages.resent_from_message_id).
-- DATA IMPACT:
--   Table affected: crm_messages; sin cambios de filas, backfill ni FKs.
--   Destructive operations: ninguna. Las escrituras siguen permitidas durante la construcción.
--   Idempotency: IF NOT EXISTS. Un índice INVALID por una construcción interrumpida
--     requiere revisión del operador (vendix-prisma-migrations, Rule 8).
-- Este archivo debe contener UNA sola sentencia: CONCURRENTLY no puede correr dentro
-- de la transacción implícita que Prisma abre para un archivo con varias.
-- Approval: plan ODD QUI-1198 (odd/tasks/bandeja-correos-enviados.md, D1).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "crm_messages_resent_from_message_id_idx" ON "crm_messages"("resent_from_message_id");
