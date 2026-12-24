-- QUI-1228: permisos de Configuración → Seguridad. Uno para ver sesiones,
-- accesos y auditoría de la tienda; otro para cerrar sesiones. Los reciben los
-- roles que ya administran usuarios (super_admin, owner, admin).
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
    'store:security:read',
    'Ver sesiones, intentos de acceso y auditoría de la tienda',
    '/api/store/security/*',
    'GET',
    'active',
    FALSE
  ),
  (
    'store:security:sessions:close',
    'Cerrar sesiones del personal de la tienda',
    '/api/store/security/sessions/*',
    'DELETE',
    'active',
    FALSE
  )
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('super_admin', 'store:security:read'),
  ('owner', 'store:security:read'),
  ('admin', 'store:security:read'),
  ('super_admin', 'store:security:sessions:close'),
  ('owner', 'store:security:sessions:close'),
  ('admin', 'store:security:sessions:close')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
