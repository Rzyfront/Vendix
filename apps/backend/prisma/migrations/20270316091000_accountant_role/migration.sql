-- C5 (Parte C) · rol global `accountant` (Contador), 13-dic-2026.
-- Decisiones C5 (Rafael, 5A): el Contador ve TODO lo de contabilidad e
-- impuestos (retenciones, exógena, reportes contables, declaraciones, cierre) y
-- trabaja completo ahí (asientos, períodos, conciliación, presupuestos, activos
-- fijos, retenciones, exógena, declaraciones, cierre) SIN usuarios, planes ni
-- pagos/suscripción. Es un rol aparte: NO cambia fiscal_supervisor (sin
-- withholding:read ni store:accounting:reports:read, decisión del 12-dic 18:19)
-- ni supervisor/employee (sin store:settings:read).
-- Excluidos a propósito: usuarios y roles, suscripciones/planes/pagos,
-- store:settings:* salvo la lectura de identidad y estado fiscal
-- (store:settings:fiscal_data:read y store:settings:fiscal_status:read),
-- escrituras de facturación, todo :delete, la escritura de consolidación, escrituras de
-- fiscal_data/fiscal_status, escrituras de cuentas y mapeos (#1836), cartera de
-- pagos, nómina y organization:* salvo el par de organización de la exógena
-- (organization:exogenous:read/preview, reglas de Luna 13-dic: exógena,
-- reportes financieros y taxes:ica:report generan archivo en S3 y son su
-- trabajo). Vex no cambia (owner y admin).
-- Alcance declarado (se conserva por decisión C5, dentro de «retenciones»; ver
-- ACCOUNTANT_DECLARED_SCOPE en `permission-role-decisions.ts`):
--   withholding:read abre el Formulario 220 por empleado, con salarios
--     (store/withholding-tax/withholding-tax.controller.ts:245);
--   withholding:write permite fijar account_code en los conceptos de retención.
-- Misma lista que ACCOUNTANT_PERMISSIONS en `permissions-roles.seed.ts`; la fija
-- `src/domains/auth/accountant-role.spec.ts`.
--
-- DATA IMPACT: roles +1 (accountant, global) ; role_permissions +54
-- solo INSERT idempotente; no toca otros roles
--   Tables affected: roles (+1 fila de sistema, organization_id NULL),
--     role_permissions (+54 filas del rol accountant).
--   Destructive operations: none. Sin UPDATE, DELETE ni DDL.
--   FK/cascade risk: none.
--   Locks: tablas pequeñas; lock_timeout acotado.
--   Idempotency: rol con WHERE NOT EXISTS; permisos con ON CONFLICT ("role_id", "permission_id") DO NOTHING.
--     Si un permiso no existe, el JOIN lo omite (el seed lo completa al desplegar).
--   Approval: pedido explícito de Rafael (Parte C, C5 · 5A).

SET LOCAL lock_timeout = '5s';

INSERT INTO "roles" ("name", "description", "is_system_role", "organization_id", "store_id", "created_at", "updated_at")
SELECT 'accountant',
       'Contador: contabilidad, impuestos, retenciones, exógena, declaraciones y cierre del mes',
       TRUE, NULL, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (
  SELECT 1 FROM "roles" r
  WHERE r."name" = 'accountant'
    AND r."organization_id" IS NULL
);

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('accountant', 'store:accounting:chart_of_accounts:read'),
  ('accountant', 'store:accounting:fiscal_periods:read'),
  ('accountant', 'store:accounting:account_mappings:read'),
  ('accountant', 'store:accounting:journal_entries:read'),
  ('accountant', 'store:accounting:bank_reconciliation:read'),
  ('accountant', 'store:accounting:budgets:read'),
  ('accountant', 'store:accounting:consolidation:read'),
  ('accountant', 'store:accounting:fixed_assets:read'),
  ('accountant', 'store:accounting:reports:read'),
  ('accountant', 'store:reports:read'),
  ('accountant', 'reports:financial:read'),
  ('accountant', 'withholding:read'),
  ('accountant', 'exogenous:read'),
  ('accountant', 'store:exogenous:config:read'),
  ('accountant', 'taxes:ica:read'),
  ('accountant', 'store:taxes:read'),
  ('accountant', 'store:fiscal:dashboard:read'),
  ('accountant', 'store:fiscal:obligations:read'),
  ('accountant', 'store:fiscal:declarations:read'),
  ('accountant', 'store:fiscal:close:read'),
  ('accountant', 'store:fiscal:evidence:read'),
  ('accountant', 'store:fiscal:history:read'),
  ('accountant', 'store:fiscal:rules:read'),
  ('accountant', 'store:settings:fiscal_status:read'),
  ('accountant', 'store:settings:fiscal_data:read'),
  ('accountant', 'invoicing:read'),
  ('accountant', 'invoicing:received:read'),
  ('accountant', 'invoicing:profiles:read'),
  ('accountant', 'store:accounts_receivable:read'),
  ('accountant', 'store:accounts_payable:read'),
  ('accountant', 'store:accounting:journal_entries:create'),
  ('accountant', 'store:accounting:journal_entries:update'),
  ('accountant', 'store:accounting:journal_entries:post'),
  ('accountant', 'store:accounting:journal_entries:void'),
  ('accountant', 'store:accounting:fiscal_periods:create'),
  ('accountant', 'store:accounting:fiscal_periods:update'),
  ('accountant', 'store:accounting:bank_reconciliation:create'),
  ('accountant', 'store:accounting:bank_reconciliation:update'),
  ('accountant', 'store:accounting:budgets:create'),
  ('accountant', 'store:accounting:budgets:update'),
  ('accountant', 'store:accounting:fixed_assets:write'),
  ('accountant', 'withholding:write'),
  ('accountant', 'exogenous:write'),
  ('accountant', 'store:exogenous:config:write'),
  ('accountant', 'store:exogenous:preview'),
  ('accountant', 'organization:exogenous:read'),
  ('accountant', 'organization:exogenous:preview'),
  ('accountant', 'taxes:ica:report'),
  ('accountant', 'store:fiscal:obligations:write'),
  ('accountant', 'store:fiscal:declarations:write'),
  ('accountant', 'store:fiscal:close:write'),
  ('accountant', 'store:fiscal:evidence:write'),
  ('accountant', 'store:taxes:create'),
  ('accountant', 'store:taxes:update')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
