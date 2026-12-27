-- Vendix Print · permisos. Configurar (equipos, impresoras y reglas) queda en
-- dueño, administrador y gerente. Enviar a imprimir y resolver una falla
-- («Reintentar», «Usar otra impresora») lo tienen los roles que hoy ya imprimen
-- comandas o tickets. Para ticket y factura la API pide además un permiso que
-- permita abrirlos, así que cocina solo maneja comandas. Misma lista en el seed (permissions-roles.seed.ts y
-- LODGING_ROLE_PERMISSIONS para receptionist).
--
-- DATA IMPACT:
--   Tables affected: permissions (3 INSERT), role_permissions (≤18 INSERT).
--   Solo roles de sistema (organization_id NULL). Si un rol no existe, el JOIN lo omite.
--   Destructive operations: ninguna. Ninguna fila existente se modifica ni se borra.
--   FK/cascade risk: ninguno.
--   Idempotency: ON CONFLICT DO NOTHING.

SET LOCAL lock_timeout = '5s';

INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission")
VALUES
  ('store:vendix_print:read', 'Ver equipos, impresoras y reglas de Vendix Print', '/api/store/vendix-print/agents', 'GET', 'active', FALSE),
  ('store:vendix_print:manage', 'Vincular equipos y configurar impresoras y reglas de Vendix Print', '/api/store/vendix-print/pairing-codes', 'POST', 'active', FALSE),
  ('store:vendix_print:print', 'Enviar a imprimir con Vendix Print y resolver fallas de impresión', '/api/store/vendix-print/jobs', 'POST', 'active', FALSE)
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('super_admin', 'store:vendix_print:read'),
  ('owner', 'store:vendix_print:read'),
  ('admin', 'store:vendix_print:read'),
  ('manager', 'store:vendix_print:read'),
  ('super_admin', 'store:vendix_print:manage'),
  ('owner', 'store:vendix_print:manage'),
  ('admin', 'store:vendix_print:manage'),
  ('manager', 'store:vendix_print:manage'),
  ('super_admin', 'store:vendix_print:print'),
  ('owner', 'store:vendix_print:print'),
  ('admin', 'store:vendix_print:print'),
  ('manager', 'store:vendix_print:print'),
  ('supervisor', 'store:vendix_print:print'),
  ('cashier', 'store:vendix_print:print'),
  ('employee', 'store:vendix_print:print'),
  ('waiter', 'store:vendix_print:print'),
  ('kitchen', 'store:vendix_print:print'),
  ('receptionist', 'store:vendix_print:print')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
