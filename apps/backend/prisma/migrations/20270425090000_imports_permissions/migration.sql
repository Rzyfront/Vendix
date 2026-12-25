-- Importador universal (u6-00b, D21, 23-dic-2026): permisos del importador.
-- Hasta aquí `store:imports:*` solo existía en el seed: sin él, todo respondía
-- 403. Reparto (odd/tasks/importador-universal.md §11.1):
--   owner    los cinco;
--   admin    todos menos store:imports:archive:delete;
--   manager  use, read y revert, sin store:imports:archive:*;
--   super_admin los cinco, como todo permiso del seed (el guard ya lo deja pasar).
-- Los roles operativos no reciben ninguno (PENDING_DECISION en
-- `src/domains/auth/permission-role-decisions.ts`).
-- Mismas filas y pares que el seed (permissions-roles.seed.ts); los compara
-- `src/domains/auth/imports-permissions.spec.ts`.
--
-- DATA IMPACT:
--   Tables affected: roles (0 en una base con seed; hasta 3 INSERT en una base
--     creada solo con migraciones, donde owner, admin y manager aún no existen),
--     permissions (≤5 INSERT), role_permissions (≤17 INSERT: super_admin 5,
--     owner 5, admin 4, manager 3).
--   Solo roles de sistema (organization_id NULL). Los roles personalizados de
--     cada organización no se tocan.
--   Destructive operations: ninguna. Ninguna fila existente se modifica ni se
--     borra; un permiso o una asignación que ya exista queda como está.
--   FK/cascade risk: ninguno.
--   Locks: tablas pequeñas; lock_timeout acotado.
--   Idempotency: roles con WHERE NOT EXISTS; permisos y asignaciones con ON
--     CONFLICT DO NOTHING. Re-ejecutarla no cambia nada.
--   Approval: plan D21 aprobado por Rafael (23-dic-2026), unidad u6-00b.

SET LOCAL lock_timeout = '5s';

-- Mismo nombre y descripción que el seed, que los busca por nombre y los reutiliza.
INSERT INTO "roles" ("name", "description", "is_system_role", "organization_id", "store_id", "created_at", "updated_at")
SELECT v."name", v."description", TRUE, NULL, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM (VALUES
  ('owner', 'Propietario de la organización'),
  ('admin', 'Administrador de la organización'),
  ('manager', 'Gerente de tienda')
) AS v ("name", "description")
WHERE NOT EXISTS (
  SELECT 1 FROM "roles" r
  WHERE r."name" = v."name"
    AND r."organization_id" IS NULL
);

INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission", "created_at", "updated_at")
VALUES
  ('store:imports:use', 'Abrir el importador, subir y analizar archivos',
   '/api/store/imports', 'POST', 'active', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('store:imports:read', 'Ver el historial y el detalle de las importaciones',
   '/api/store/imports', 'GET', 'active', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('store:imports:revert', 'Deshacer una importación',
   '/api/store/imports/:id/revert', 'POST', 'active', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('store:imports:archive:read', 'Descargar el archivo original de una importación',
   '/api/store/imports/:public_id/sources/:source_id/original', 'GET', 'active', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('store:imports:archive:delete', 'Eliminar el archivo original de una importación',
   '/api/store/imports/:public_id/sources/:source_id/original', 'DELETE', 'active', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('super_admin', 'store:imports:use'),
  ('super_admin', 'store:imports:read'),
  ('super_admin', 'store:imports:revert'),
  ('super_admin', 'store:imports:archive:read'),
  ('super_admin', 'store:imports:archive:delete'),
  ('owner', 'store:imports:use'),
  ('owner', 'store:imports:read'),
  ('owner', 'store:imports:revert'),
  ('owner', 'store:imports:archive:read'),
  ('owner', 'store:imports:archive:delete'),
  ('admin', 'store:imports:use'),
  ('admin', 'store:imports:read'),
  ('admin', 'store:imports:revert'),
  ('admin', 'store:imports:archive:read'),
  ('manager', 'store:imports:use'),
  ('manager', 'store:imports:read'),
  ('manager', 'store:imports:revert')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
