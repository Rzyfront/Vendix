-- QUI-1196 · Notificaciones por flujo: valores de enum nuevos, en su propia
-- migración porque ADD VALUE no puede usarse en la misma transacción que lo crea.
--   - notification_type_enum.notification_flow_attention: aviso a los
--     administradores cuando un flujo deja de enviar por WhatsApp.
--   - template_assignment_scope_enum.notification_flow: plantilla asignada a un
--     flujo de notificación (`scope_ref` = clave del flujo).
-- DATA IMPACT:
-- Tables affected: none (enum values only)
-- Expected row changes: none
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD VALUE IF NOT EXISTS

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'notification_flow_attention';
ALTER TYPE "template_assignment_scope_enum" ADD VALUE IF NOT EXISTS 'notification_flow';
