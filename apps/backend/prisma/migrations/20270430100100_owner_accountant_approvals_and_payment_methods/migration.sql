-- T37.5, T37.6 y T37.7: tres permisos nuevos.
--   store:products:taxes:approve: aprobar en lista el impuesto de los productos
--     (Excel, Vex, edición masiva). Dueño y contador.
--   store:accounting:bank_reconciliation:approve_adjustments: aprobar, registrar
--     o descartar ajustes de la conciliación. Dueño y contador.
--   store:payment_methods:manage: Configuración → Métodos de pago. Dueño,
--     administrador y gerente.
-- Mismas filas y mismos roles en el seed (permissions-roles.seed.ts).
--
-- DATA IMPACT:
--   Tables affected: permissions (3 INSERT), role_permissions (≤10 INSERT).
--   Solo roles de sistema (organization_id NULL). Si un rol no existe, el JOIN lo omite.
--   Los roles creados por cada negocio no se tocan: su dueño los asigna en Roles.
--   Destructive operations: ninguna. Ninguna fila existente se modifica ni se borra.
--   FK/cascade risk: ninguno.
--   Idempotency: ON CONFLICT DO NOTHING.

SET LOCAL lock_timeout = '5s';

INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission")
VALUES
  (
    'store:products:taxes:approve',
    'Aprobar cambios de impuestos de varios productos (Excel, Vex y edición masiva)',
    '/api/store/products/taxes/excel/apply',
    'POST',
    'active',
    FALSE
  ),
  (
    'store:accounting:bank_reconciliation:approve_adjustments',
    'Aprobar los ajustes de la conciliación bancaria',
    '/api/store/accounting/bank-reconciliation/reconciliations/:id/adjustments/approve',
    'POST',
    'active',
    FALSE
  ),
  (
    'store:payment_methods:manage',
    'Ver y configurar los métodos de pago de la tienda',
    '/api/store/payment-methods/enable/:systemMethodId',
    'POST',
    'active',
    FALSE
  )
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('super_admin', 'store:products:taxes:approve'),
  ('owner', 'store:products:taxes:approve'),
  ('accountant', 'store:products:taxes:approve'),
  ('super_admin', 'store:accounting:bank_reconciliation:approve_adjustments'),
  ('owner', 'store:accounting:bank_reconciliation:approve_adjustments'),
  ('accountant', 'store:accounting:bank_reconciliation:approve_adjustments'),
  ('super_admin', 'store:payment_methods:manage'),
  ('owner', 'store:payment_methods:manage'),
  ('admin', 'store:payment_methods:manage'),
  ('manager', 'store:payment_methods:manage')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
