-- QUI-1198 · Bandeja con todos los correos enviados a clientes (P1, enums).
--
-- `bounced`: estado de entrega nuevo de crm_messages (el servidor del
-- destinatario rechazó un correo que el proveedor ya había aceptado).
-- `crm_message_origin_enum`: origen de un correo saliente registrado
-- (notificación, mensaje directo, campaña, flujo, reenvío).
--
-- DATA IMPACT:
--   Tables affected: ninguna; tipo crm_message_status_enum (1 valor nuevo) y
--     tipo nuevo crm_message_origin_enum.
--   Expected row changes: 0. No DML.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni CASCADE.
--   FK/cascade risk: ninguno.
--   Idempotency: ADD VALUE IF NOT EXISTS y CREATE TYPE protegido por pg_type.
--     Los valores no se usan en esta migración (las columnas llegan en
--     20270304090100).
--   Approval: plan ODD QUI-1198 (odd/tasks/bandeja-correos-enviados.md, D1).

ALTER TYPE "crm_message_status_enum" ADD VALUE IF NOT EXISTS 'bounced' AFTER 'received';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'crm_message_origin_enum') THEN
    CREATE TYPE "crm_message_origin_enum" AS ENUM ('notification', 'direct', 'campaign', 'flow', 'resend');
  END IF;
END $$;
