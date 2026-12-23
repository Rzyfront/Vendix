-- Hotfix pos-direccion-cliente (12-dic-2026): permiso específico para poner a
-- mano el precio del envío. Lo exigen el cobro POS (`manual_shipping_price`),
-- el editor de órdenes (`manual_shipping_price`) y
-- `POST /store/shipping/manual-quote`. La tarifa automática no lo necesita.
-- Owner, admin, manager y supervisor de sistema lo reciben por defecto; el
-- cajero de sistema NO (decisión de Rafael, 12-dic-2026 23:43).
-- Cualquier otro rol (de sistema o personalizado) lo recibe solo si se le
-- asigna a mano desde la gestión de roles.
-- Misma definición en el seed (`permissions-roles.seed.ts`) y la fija
-- `src/domains/auth/shipping-price-override-permission.spec.ts`.
--
-- DATA IMPACT:
--   Tables affected: permissions (1 INSERT), role_permissions (≤4 INSERT).
--   Expected row changes: 1 permiso nuevo; 4 asignaciones (owner, admin,
--     manager y supervisor de sistema, organization_id NULL). Si el permiso ya existe (seed corrido
--     antes), ON CONFLICT lo salta; si el rol ya lo tiene, también.
--   Destructive operations: none. Ninguna fila existente se modifica ni se borra.
--     Los roles personalizados existentes no cambian.
--   FK/cascade risk: none (no se toca ninguna FK).
--   Locks: permissions y role_permissions son pequeñas; lock_timeout acotado.
--   Idempotency: INSERT ... ON CONFLICT DO NOTHING en ambas tablas.
--   Approval: decisión explícita de Rafael en el brief del hotfix POS
--     (12-dic-2026, P2).

SET LOCAL lock_timeout = '5s';

INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission", "created_at", "updated_at")
VALUES
  ('store:pos:shipping_price_override',
   'Cambiar a mano el precio del envío en el POS y en el editor de órdenes',
   '/api/store/shipping/manual-quote', 'POST', 'active', FALSE,
   CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM "roles" r
JOIN "permissions" p ON p."name" IN ('store:pos:shipping_price_override')
WHERE r."name" IN ('owner', 'admin', 'manager', 'supervisor')
  AND r."organization_id" IS NULL
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
