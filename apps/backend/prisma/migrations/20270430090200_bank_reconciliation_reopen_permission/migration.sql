-- QUI-1330: permiso especial para reabrir una conciliación bancaria cerrada.
-- Lo reciben dueño, administrador y contador; el gerente no.
-- Misma fila y mismos roles en el seed (permissions-roles.seed.ts).
--
-- DATA IMPACT:
--   Tables affected: permissions (1 INSERT), role_permissions (≤4 INSERT).
--   Solo roles de sistema (organization_id NULL). Si un rol no existe, el JOIN lo omite.
--   Destructive operations: ninguna. Ninguna fila existente se modifica ni se borra.
--   FK/cascade risk: ninguno.
--   Idempotency: ON CONFLICT DO NOTHING.

SET LOCAL lock_timeout = '5s';

INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission")
VALUES
  (
    'store:accounting:bank_reconciliation:reopen',
    'Reabrir una conciliación bancaria cerrada',
    '/api/store/accounting/bank-reconciliation/reconciliations/:id/reopen',
    'POST',
    'active',
    FALSE
  )
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('super_admin', 'store:accounting:bank_reconciliation:reopen'),
  ('owner', 'store:accounting:bank_reconciliation:reopen'),
  ('admin', 'store:accounting:bank_reconciliation:reopen'),
  ('accountant', 'store:accounting:bank_reconciliation:reopen')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
