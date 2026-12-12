-- permisos-roles F2 (12-dic-2026): los roles base de sistema no tenían
-- permisos de LECTURA (u operación evidente) que los módulos de su panel por
-- defecto piden: la pantalla respondía 403 o quedaba vacía/«sin configurar».
-- Solo lectura u operación sin dinero: nada de configuración, borrado,
-- anulación, precio libre, reembolsos ni escritura de nómina o datos fiscales.
-- Descargas que SÍ quedan:
--   fiscal_supervisor · invoicing:read → GET store/invoicing/:id/pdf (una
--     factura: genera y guarda el PDF la primera vez, S3 + invoices.pdf_url;
--     no altera numeración, estado DIAN ni valores) y
--     store/invoicing/pdf-preview (no persiste);
--   fiscal_supervisor · withholding:read → GET store/withholding-tax/orders/
--     :orderId/certificate/:fileId/download (un certificado) y GET
--     store/withholding-tax/certificates/employee/:employeeId (Formulario 220
--     por empleado, con salario y deducciones). Confirmación de Rafael
--     «Para decidir»;
--   fiscal_supervisor · store:accounting:reports:read → GET
--     store/vex-fiscal-log/export (XLSX de la bitácora fiscal de Vex con el
--     usuario de cada acción). Confirmación de Rafael «Para decidir».
-- fiscal_supervisor · store:accounts_payable:read ya NO abre POST
--   store/accounts-payable/sweep-due (barre todas las tiendas): esa ruta pide
--   store:accounts_payable:schedule, que el rol no tiene.
-- «Para decidir» (NO se conceden aquí):
--   fiscal_supervisor: store:payroll:runs:read y organization:payroll:runs:read
--     (dian-status cambia el estado de la corrida y contabiliza retenciones;
--     pila/generate y pila/flat-file anulan la planilla vigente),
--     store:payroll:read (salarios por persona y 6 descargas XLSX/PDF),
--     payroll:read (desprendible PDF por persona), store:payroll:advances:read
--     (sus GET marcan cuotas vencidas como overdue), store:payroll:employees:read
--     (recalcula la retención), exogenous:read y organization:exogenous:read
--     (la primera descarga sube a S3 y guarda file_key; auxiliar con nómina por
--     empleado), reports:financial:read (export de consolidación sube a S3),
--     organization:payroll:employees:read (salario, cuenta bancaria y documento
--     de cada empleado de la organización), organization:accounts_receivable:read
--     y organization:accounts_payable:read (su panel por defecto no muestra
--     Cartera de organización).
--   waiter: store:reservations:read (XLSX de hasta 10.000 reservas con
--     teléfono y formularios con datos personales), reservations:create/update.
--   employee: store:customers:create (también abre la carga masiva y la
--     importación con IA de clientes; separarlas exige un permiso nuevo).
--   supervisor: store:analytics:read (exportaciones XLSX masivas),
--     store:pos:access, listas de precios. Cajero: invoicing:write, cotizaciones
--     con precio, etc.
-- Misma lista en el seed (`permissions-roles.seed.ts`, constantes *_GAPS_F2,
-- y LODGING_ROLE_PERMISSIONS para receptionist) y la fija
-- `src/domains/auth/role-permission-gaps-f2.spec.ts`.
--
-- DATA IMPACT:
--   Tables affected: role_permissions (solo INSERT).
--   Expected row changes: ≤64 inserts (cashier 2, supervisor 15, employee 7, waiter 8, receptionist 5, fiscal_supervisor 22, plant_manager 2, production_planner 2, production_operator 1).
--     Solo roles de sistema (organization_id NULL); son globales, cubren a
--     todas las organizaciones. Si un rol o permiso no existe, el JOIN lo
--     omite (no falla); si el rol ya lo tiene, ON CONFLICT lo salta.
--   Destructive operations: none. Ninguna fila existente se modifica ni se borra.
--   FK/cascade risk: none (no se toca ninguna FK).
--   Locks: role_permissions es pequeña; lock_timeout acotado por si acaso.
--   Idempotency: INSERT ... SELECT ... ON CONFLICT ("role_id", "permission_id") DO NOTHING.
--   Approval: pedido explícito de Rafael en el brief permisos-roles F2 (12-dic-2026).

SET LOCAL lock_timeout = '5s';

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM (VALUES
  ('cashier', 'store:quotations:read'),
  ('cashier', 'store:quotations:read:one'),
  ('supervisor', 'store:customers:read'),
  ('supervisor', 'store:dispatch_routes:read'),
  ('supervisor', 'store:dispatch_routes:read:one'),
  ('supervisor', 'store:layaway:read'),
  ('supervisor', 'store:quotations:read'),
  ('supervisor', 'store:quotations:read:one'),
  ('supervisor', 'store:product_options:read'),
  ('supervisor', 'store:tables:read'),
  ('supervisor', 'store:table_sessions:read'),
  ('supervisor', 'store:kds:read'),
  ('supervisor', 'store:kitchen_fire:read'),
  ('supervisor', 'store:kds_sessions:read'),
  ('supervisor', 'store:menus:read'),
  ('supervisor', 'store:settings:read'),
  ('supervisor', 'store:business_hours:read'),
  ('employee', 'store:settings:read'),
  ('employee', 'store:inventory:stock_levels:read'),
  ('employee', 'store:promotions:read'),
  ('employee', 'store:product_options:read'),
  ('employee', 'store:wallets:read'),
  ('employee', 'store:reservations:create'),
  ('employee', 'store:reservations:queue:read'),
  ('waiter', 'store:menus:read'),
  ('waiter', 'store:kds:read'),
  ('waiter', 'store:kds_sessions:read'),
  ('waiter', 'store:categories:read'),
  ('waiter', 'store:brands:read'),
  ('waiter', 'store:product_options:read'),
  ('waiter', 'store:taxes:read'),
  ('waiter', 'store:promotions:read'),
  ('receptionist', 'store:categories:read'),
  ('receptionist', 'store:brands:read'),
  ('receptionist', 'store:product_options:read'),
  ('receptionist', 'store:taxes:read'),
  ('receptionist', 'store:promotions:read'),
  ('fiscal_supervisor', 'invoicing:read'),
  ('fiscal_supervisor', 'store:accounting:journal_entries:read'),
  ('fiscal_supervisor', 'store:accounting:chart_of_accounts:read'),
  ('fiscal_supervisor', 'store:accounting:fiscal_periods:read'),
  ('fiscal_supervisor', 'store:accounting:account_mappings:read'),
  ('fiscal_supervisor', 'store:accounting:reports:read'),
  ('fiscal_supervisor', 'store:accounts_receivable:read'),
  ('fiscal_supervisor', 'store:accounts_payable:read'),
  ('fiscal_supervisor', 'withholding:read'),
  ('fiscal_supervisor', 'store:exogenous:config:read'),
  ('fiscal_supervisor', 'taxes:ica:read'),
  ('fiscal_supervisor', 'store:payroll:settlements:read'),
  ('fiscal_supervisor', 'store:payroll:novelties:read'),
  ('fiscal_supervisor', 'store:payroll:settings:read'),
  ('fiscal_supervisor', 'organization:accounting:chart_of_accounts:read'),
  ('fiscal_supervisor', 'organization:accounting:journal_entries:read'),
  ('fiscal_supervisor', 'organization:accounting:fiscal_periods:read'),
  ('fiscal_supervisor', 'organization:accounting:account_mappings:read'),
  ('fiscal_supervisor', 'organization:exogenous:config:read'),
  ('fiscal_supervisor', 'organization:taxes:ica:read'),
  ('fiscal_supervisor', 'organization:payroll:settlements:read'),
  ('fiscal_supervisor', 'organization:payroll:novelties:read'),
  ('plant_manager', 'store:products:read'),
  ('plant_manager', 'store:inventory:locations:read'),
  ('production_planner', 'store:products:read'),
  ('production_planner', 'store:inventory:locations:read'),
  ('production_operator', 'store:products:read')
) AS g ("role_name", "permission_name")
JOIN "roles" r ON r."name" = g."role_name" AND r."organization_id" IS NULL
JOIN "permissions" p ON p."name" = g."permission_name"
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
