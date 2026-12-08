-- QUI-1198 · Bandeja con todos los correos enviados (P1): valida la FK de reenvío
-- creada NOT VALID en 20270304090100.
-- DATA IMPACT:
--   Table affected: crm_messages; sin cambios de filas. VALIDATE toma
--   SHARE UPDATE EXCLUSIVE: las escrituras siguen fluyendo mientras recorre la tabla
--   (la columna es nueva y está en NULL en todas las filas existentes).
--   Destructive operations: ninguna.
--   Idempotency: VALIDATE sobre una restricción ya válida no hace nada.
--   Approval: plan ODD QUI-1198 (odd/tasks/bandeja-correos-enviados.md, D1).
ALTER TABLE "crm_messages" VALIDATE CONSTRAINT "crm_messages_resent_from_message_id_fkey";
