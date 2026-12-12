-- permisos-cajero (hotfix, 12-dic-2026): el rol de sistema `cashier` no tenía
-- los permisos que el flujo de caja del POS pide. Síntoma en prod: el cajero
-- pulsa «Factura» y el POS dice «No hay configuración DIAN activa» porque no
-- puede leer la config DIAN (`invoicing:read`).
--
-- Solo operar: lectura de la config DIAN/facturas, promociones activas,
-- opciones de producto, saldo de billetera y disponibilidad para programar.
-- NO se dan store:price-tiers:read (sin store:products:apply_pricing_tier el
-- cobro de una presentación pistoleada falla con 403) ni store:layaway:create
-- (precio libre por API sin store:pos:price_override): quedan «Para decidir».
-- NADA de configuración (sin invoicing:write ni
-- invoicing:delete, perfiles fiscales, resoluciones, conexiones DIAN ni
-- recepción de documentos). La misma lista está en el seed
-- (`permissions-roles.seed.ts`, filtro de cashier) y la fija
-- `src/domains/auth/cashier-cash-flow-permissions.spec.ts`.
--
-- DATA IMPACT:
--   Tables affected: role_permissions (solo INSERT).
--   Expected row changes: ≤5 inserts — un permiso por fila para el único rol de
--     sistema `cashier` (organization_id NULL; en prod roles.id = 10). Los
--     roles de sistema son globales: cubre a todos los usuarios cajero.
--     Si un permiso no existe en `permissions`, el JOIN lo omite (no falla);
--     si el rol ya lo tiene, ON CONFLICT lo salta.
--   Destructive operations: none. Ninguna fila existente se modifica ni se borra.
--   FK/cascade risk: none (no se toca ninguna FK).
--   Locks: role_permissions es pequeña; lock_timeout acotado por si acaso.
--   Idempotency: INSERT ... SELECT ... ON CONFLICT ("role_id", "permission_id") DO NOTHING.
--   Approval: pedido explícito de Rafael en el brief del hotfix permisos-cajero (12-dic-2026).

SET LOCAL lock_timeout = '5s';

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM "roles" r
JOIN "permissions" p ON p."name" IN (
  'invoicing:read',
  'store:promotions:read',
  'store:product_options:read',
  'store:wallets:read',
  'store:scheduled_orders:read'
)
WHERE r."name" = 'cashier'
  AND r."organization_id" IS NULL
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
