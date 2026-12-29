-- Importador universal (u6-04, odd/tasks/importador-universal.md §18.2, D21):
-- permiso para descargar en Excel las filas del archivo histórico. Reparto:
--   owner y admin   lo reciben, como `store:imports:archive:read`: admin ya
--                   puede descargar el archivo original, que trae lo mismo;
--   super_admin     como todo permiso del seed;
--   manager         no: tampoco tiene `store:imports:archive:read` (D21).
-- Los roles operativos no lo reciben (PENDING_DECISION en
-- `src/domains/auth/permission-role-decisions.ts`).
-- Misma fila y pares que el seed (permissions-roles.seed.ts); los compara
-- `src/domains/auth/imports-permissions.spec.ts`.
--
-- DATA IMPACT:
--   Tables affected: permissions (≤1 INSERT), role_permissions (≤3 INSERT:
--     super_admin, owner y admin). Un rol que aún no exista no recibe nada
--     aquí: lo completa el seed.
--   Solo roles de sistema (organization_id NULL). Los roles personalizados de
--     cada organización no se tocan.
--   Destructive operations: ninguna. Ninguna fila existente se modifica ni se
--     borra; un permiso o una asignación que ya exista queda como está.
--   FK/cascade risk: ninguno.
--   Locks: tablas pequeñas; lock_timeout acotado.
--   Idempotency: ON CONFLICT DO NOTHING. Re-ejecutarla no cambia nada.
--   Approval: plan odd/tasks/importador-universal.md (D21), unidad u6-04.

SET LOCAL lock_timeout = '5s';

INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission", "created_at", "updated_at")
VALUES
  ('store:imports:archive:export', 'Descargar en Excel los datos guardados del sistema anterior',
   '/api/store/imports/archive/:archive_id/export', 'POST', 'active', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('super_admin', 'store:imports:archive:export'),
  ('owner', 'store:imports:archive:export'),
  ('admin', 'store:imports:archive:export')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
