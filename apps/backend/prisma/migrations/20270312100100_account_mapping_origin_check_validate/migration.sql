-- Cuentas contables de raíz (r3 H12): valida el CHECK de origin creado NOT
-- VALID en 20270312090000_account_mapping_origin.
-- DATA IMPACT:
--   Table affected: accounting_account_mappings; sin cambios de filas. VALIDATE
--   toma SHARE UPDATE EXCLUSIVE: lecturas y escrituras siguen fluyendo mientras
--   recorre la tabla (todas las filas tienen 'user' o 'system': la columna nace
--   con DEFAULT 'user' y el backfill solo escribe 'system').
--   Destructive operations: ninguna.
--   Idempotency: VALIDATE sobre una restricción ya válida no hace nada.
SET LOCAL lock_timeout = '5s';
ALTER TABLE accounting_account_mappings VALIDATE CONSTRAINT accounting_account_mappings_origin_check;
