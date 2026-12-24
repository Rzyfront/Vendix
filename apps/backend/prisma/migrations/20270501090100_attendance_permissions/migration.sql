-- QUI-1375: permisos de Asistencia. Ver lo propio lo recibe todo el personal;
-- ver el reporte, corregir y configurar, los roles que administran (super_admin,
-- owner, admin). Mismas filas y mismos roles en el seed (permissions-roles.seed.ts).
--
-- DATA IMPACT:
--   Tables affected: permissions (4 INSERT), role_permissions (≤26 INSERT).
--   Solo roles de sistema (organization_id NULL). Si un rol no existe, el JOIN lo omite.
--   Destructive operations: ninguna. Ninguna fila existente se modifica ni se borra.
--   FK/cascade risk: ninguno.
--   Idempotency: ON CONFLICT DO NOTHING.

SET LOCAL lock_timeout = '5s';

INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission")
VALUES
  (
    'store:attendance:self',
    'Ver mis propias asistencias',
    '/api/store/attendance/me/records',
    'GET',
    'active',
    FALSE
  ),
  (
    'store:attendance:read',
    'Ver el reporte de asistencia, quién está ahora y descargarlo',
    '/api/store/attendance/records',
    'GET',
    'active',
    FALSE
  ),
  (
    'store:attendance:correct',
    'Corregir entradas y salidas del personal con motivo',
    '/api/store/attendance/corrections',
    'POST',
    'active',
    FALSE
  ),
  (
    'store:attendance:configure',
    'Configurar la asistencia y excluir personas',
    '/api/store/attendance/settings',
    'PUT',
    'active',
    FALSE
  )
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('super_admin', 'store:attendance:self'),
  ('owner', 'store:attendance:self'),
  ('admin', 'store:attendance:self'),
  ('manager', 'store:attendance:self'),
  ('supervisor', 'store:attendance:self'),
  ('employee', 'store:attendance:self'),
  ('cashier', 'store:attendance:self'),
  ('carrier', 'store:attendance:self'),
  ('waiter', 'store:attendance:self'),
  ('kitchen', 'store:attendance:self'),
  ('receptionist', 'store:attendance:self'),
  ('housekeeper', 'store:attendance:self'),
  ('fiscal_supervisor', 'store:attendance:self'),
  ('accountant', 'store:attendance:self'),
  ('plant_manager', 'store:attendance:self'),
  ('production_planner', 'store:attendance:self'),
  ('production_operator', 'store:attendance:self'),
  ('super_admin', 'store:attendance:read'),
  ('owner', 'store:attendance:read'),
  ('admin', 'store:attendance:read'),
  ('super_admin', 'store:attendance:correct'),
  ('owner', 'store:attendance:correct'),
  ('admin', 'store:attendance:correct'),
  ('super_admin', 'store:attendance:configure'),
  ('owner', 'store:attendance:configure'),
  ('admin', 'store:attendance:configure')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
