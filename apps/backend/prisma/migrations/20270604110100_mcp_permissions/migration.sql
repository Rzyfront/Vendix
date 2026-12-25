-- QUI-1385: permisos para conectar una IA externa. Uno para conectar y
-- desconectar lo propio; otro para ver y desconectar lo de todos y encender la
-- función en la tienda. Los reciben super_admin, owner y admin.
-- Mismas filas y mismos roles en el seed (permissions-roles.seed.ts).
--
-- DATA IMPACT:
--   Tables affected: permissions (2 INSERT), role_permissions (≤6 INSERT).
--   Solo roles de sistema (organization_id NULL). Si un rol no existe, el JOIN lo omite.
--   Destructive operations: ninguna. Ninguna fila existente se modifica ni se borra.
--   FK/cascade risk: ninguno.
--   Idempotency: ON CONFLICT DO NOTHING.

SET LOCAL lock_timeout = '5s';

INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission")
VALUES
  (
    'store:integrations:mcp',
    'Conectar una inteligencia artificial con los permisos propios',
    '/api/store/integrations/mcp/connections',
    'GET',
    'active',
    FALSE
  ),
  (
    'store:integrations:mcp:manage',
    'Encender la conexión con inteligencias artificiales y desconectar las de todo el personal',
    '/api/store/integrations/mcp/settings',
    'PUT',
    'active',
    FALSE
  )
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('super_admin', 'store:integrations:mcp'),
  ('owner', 'store:integrations:mcp'),
  ('admin', 'store:integrations:mcp'),
  ('super_admin', 'store:integrations:mcp:manage'),
  ('owner', 'store:integrations:mcp:manage'),
  ('admin', 'store:integrations:mcp:manage')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
