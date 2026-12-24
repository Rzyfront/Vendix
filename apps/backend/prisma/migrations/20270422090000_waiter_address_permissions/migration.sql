-- Hotfix meseros-direcciones (22-dic-2026): el rol de sistema `waiter`
-- (meseros que prevenden en el POS) guarda y edita la dirección de envío en la
-- libreta del cliente al guardar una venta con domicilio
-- (POST /store/addresses y PATCH /store/addresses/:id). Sin estos permisos la
-- orden salía pero la dirección no quedaba en la ficha (403).
-- Mismos pares que el seed (permissions-roles.seed.ts, `waiterPermissionNames`).
-- `store:addresses:delete` NO se concede.
--
-- DATA IMPACT:
--   Tables affected: role_permissions (≤3 INSERT: waiter × store:addresses:read/create/update).
--   Solo el rol de sistema `waiter` (organization_id NULL), que comparten todas
--   las organizaciones y tiendas. Los roles personalizados de cada organización
--   no se tocan. Las filas de `permissions` ya existen (seed); si faltara alguna,
--   el JOIN la omite y no se inserta nada para ella.
--   Destructive operations: ninguna. Ninguna fila existente se modifica ni se borra.
--   FK/cascade risk: ninguno.
--   Idempotency: ON CONFLICT ("role_id", "permission_id") DO NOTHING; re-ejecutarla no cambia nada.
--   Approval: Rafael, 22-dic-2026 00:10 (hotfix a producción).

SET LOCAL lock_timeout = '5s';

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('waiter', 'store:addresses:read'),
  ('waiter', 'store:addresses:create'),
  ('waiter', 'store:addresses:update')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
