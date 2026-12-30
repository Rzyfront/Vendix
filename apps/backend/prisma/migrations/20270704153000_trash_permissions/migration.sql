-- QUI-1530 · Permisos de la papelera de reciclaje: solo dueño y administrador.
-- Misma lista que el seed (permissions-roles.seed.ts); la compara
-- trash-permissions.spec.ts.
--
-- DATA IMPACT:
--   Tables affected: permissions (2 INSERT), role_permissions (≤6 INSERT).
--   Expected row changes: solo filas nuevas, y solo en roles de sistema
--     (organization_id NULL). Si un rol no existe, el JOIN lo omite.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno.
--   Idempotency: ON CONFLICT DO NOTHING.

SET LOCAL lock_timeout = '5s';

INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission")
VALUES
  ('store:trash:read', 'Ver la papelera de reciclaje', '/api/store/trash', 'GET', 'active', FALSE),
  ('store:trash:delete', 'Eliminar definitivamente y vaciar la papelera de reciclaje', '/api/store/trash/:type/:id', 'DELETE', 'active', FALSE)
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('super_admin', 'store:trash:read'),
  ('owner', 'store:trash:read'),
  ('admin', 'store:trash:read'),
  ('super_admin', 'store:trash:delete'),
  ('owner', 'store:trash:delete'),
  ('admin', 'store:trash:delete')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
