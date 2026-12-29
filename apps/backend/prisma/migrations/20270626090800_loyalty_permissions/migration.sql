-- QUI-1492 · Permisos de la tarjeta de fidelidad. Misma lista que el seed
-- (permissions-roles.seed.ts); la compara loyalty-permissions.spec.ts.
--
-- DATA IMPACT:
--   Tables affected: permissions (6 INSERT), role_permissions (≤31 INSERT).
--   Expected row changes: solo filas nuevas, y solo en roles de sistema
--     (organization_id NULL). Si un rol no existe, el JOIN lo omite.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno.
--   Idempotency: ON CONFLICT DO NOTHING.

SET LOCAL lock_timeout = '5s';

INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission")
VALUES
  ('store:loyalty:read', 'Ver la tarjeta de fidelidad, sus clientes y sus sellos', '/api/store/loyalty/program', 'GET', 'active', FALSE),
  ('store:loyalty:enroll', 'Entregar la tarjeta de fidelidad a un cliente', '/api/store/loyalty/cards', 'POST', 'active', FALSE),
  ('store:loyalty:redeem', 'Usar premios de fidelidad y confirmar tarjetas', '/api/store/loyalty/rewards/:id/prepare', 'POST', 'active', FALSE),
  ('store:loyalty:adjust', 'Corregir sellos y bloquear tarjetas de fidelidad', '/api/store/loyalty/cards/:id/adjust', 'POST', 'active', FALSE),
  ('store:loyalty:manage', 'Configurar la tarjeta de fidelidad y sus premios', '/api/store/loyalty/programs', 'POST', 'active', FALSE),
  ('superadmin:loyalty:manage', 'Encender, apagar y bloquear la tarjeta de fidelidad en las tiendas', '/api/superadmin/loyalty/config', 'PATCH', 'active', TRUE)
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('super_admin', 'store:loyalty:read'),
  ('owner', 'store:loyalty:read'),
  ('admin', 'store:loyalty:read'),
  ('manager', 'store:loyalty:read'),
  ('supervisor', 'store:loyalty:read'),
  ('cashier', 'store:loyalty:read'),
  ('waiter', 'store:loyalty:read'),
  ('super_admin', 'store:loyalty:enroll'),
  ('owner', 'store:loyalty:enroll'),
  ('admin', 'store:loyalty:enroll'),
  ('manager', 'store:loyalty:enroll'),
  ('supervisor', 'store:loyalty:enroll'),
  ('cashier', 'store:loyalty:enroll'),
  ('waiter', 'store:loyalty:enroll'),
  ('super_admin', 'store:loyalty:redeem'),
  ('owner', 'store:loyalty:redeem'),
  ('admin', 'store:loyalty:redeem'),
  ('manager', 'store:loyalty:redeem'),
  ('supervisor', 'store:loyalty:redeem'),
  ('cashier', 'store:loyalty:redeem'),
  ('waiter', 'store:loyalty:redeem'),
  ('super_admin', 'store:loyalty:adjust'),
  ('owner', 'store:loyalty:adjust'),
  ('admin', 'store:loyalty:adjust'),
  ('manager', 'store:loyalty:adjust'),
  ('supervisor', 'store:loyalty:adjust'),
  ('super_admin', 'store:loyalty:manage'),
  ('owner', 'store:loyalty:manage'),
  ('admin', 'store:loyalty:manage'),
  ('manager', 'store:loyalty:manage'),
  ('super_admin', 'superadmin:loyalty:manage')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
