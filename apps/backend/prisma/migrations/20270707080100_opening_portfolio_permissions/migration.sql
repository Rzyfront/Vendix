-- Importador universal (u3-12, odd/tasks/importador-universal.md §5.5): permisos
-- para importar los saldos iniciales de cartera. Reparto:
--   owner, admin y fiscal_supervisor los dos;
--   super_admin los dos, como todo permiso del seed.
-- Los demás roles base no reciben ninguno (PENDING_DECISION en
-- `src/domains/auth/permission-role-decisions.ts`).
-- Mismas filas y pares que el seed (permissions-roles.seed.ts); los compara
-- `src/domains/auth/opening-portfolio-permissions.spec.ts`.
--
-- DATA IMPACT:
--   Tables affected: permissions (≤2 INSERT), role_permissions (≤8 INSERT:
--     2 por cada uno de super_admin, owner, admin y fiscal_supervisor). Un rol
--     que aún no exista no recibe nada aquí: lo completa el seed.
--   Solo roles de sistema (organization_id NULL). Los roles personalizados de
--     cada organización no se tocan.
--   Destructive operations: ninguna. Ninguna fila existente se modifica ni se
--     borra; un permiso o una asignación que ya exista queda como está.
--   FK/cascade risk: ninguno.
--   Locks: tablas pequeñas; lock_timeout acotado.
--   Idempotency: ON CONFLICT DO NOTHING. Re-ejecutarla no cambia nada.
--   Approval: plan odd/tasks/importador-universal.md (D17), unidad u3-12.

SET LOCAL lock_timeout = '5s';

INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission", "created_at", "updated_at")
VALUES
  ('store:accounts_receivable:import_opening', 'Importar los saldos iniciales de cartera de clientes',
   '/api/store/accounts-receivable/import-opening', 'POST', 'active', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('store:accounts_payable:import_opening', 'Importar los saldos iniciales de cuentas por pagar',
   '/api/store/accounts-payable/import-opening', 'POST', 'active', FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('super_admin', 'store:accounts_receivable:import_opening'),
  ('super_admin', 'store:accounts_payable:import_opening'),
  ('owner', 'store:accounts_receivable:import_opening'),
  ('owner', 'store:accounts_payable:import_opening'),
  ('admin', 'store:accounts_receivable:import_opening'),
  ('admin', 'store:accounts_payable:import_opening'),
  ('fiscal_supervisor', 'store:accounts_receivable:import_opening'),
  ('fiscal_supervisor', 'store:accounts_payable:import_opening')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
