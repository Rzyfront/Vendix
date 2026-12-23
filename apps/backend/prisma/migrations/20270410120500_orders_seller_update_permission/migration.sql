-- QUI-1284: permiso para corregir el vendedor de una orden. Lo reciben los
-- roles que ya administran usuarios (super_admin, owner, admin); el resto queda
-- fuera a propósito: cambia a quién se le atribuye una venta.
-- Misma fila y mismos roles en el seed (permissions-roles.seed.ts).
--
-- DATA IMPACT:
--   Tables affected: permissions (1 INSERT), role_permissions (≤3 INSERT).
--   Solo roles de sistema (organization_id NULL). Si un rol no existe, el JOIN lo omite.
--   Destructive operations: ninguna. Ninguna fila existente se modifica ni se borra.
--   FK/cascade risk: ninguno.
--   Idempotency: ON CONFLICT DO NOTHING.

SET LOCAL lock_timeout = '5s';

INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission")
VALUES (
  'store:orders:seller:update',
  'Corregir el vendedor de una orden',
  '/api/store/orders/:id/seller',
  'PATCH',
  'active',
  FALSE
)
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('super_admin', 'store:orders:seller:update'),
  ('owner', 'store:orders:seller:update'),
  ('admin', 'store:orders:seller:update')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
