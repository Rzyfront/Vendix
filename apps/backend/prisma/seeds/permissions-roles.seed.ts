import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from './shared/client';
import { syncRolePermissions } from './shared/sync-role-permissions';
import { templatesPermissionsImpliedBy } from '../../src/domains/store/templates/templates-permissions.constant';
import {
  HOUSEKEEPER_ROLE,
  LODGING_ROLE_PERMISSIONS,
  RECEPTIONIST_ROLE,
} from '../../src/common/constants/lodging-roles.constant';
import { IMPORT_PERMISSIONS } from '../../src/domains/store/imports/contracts/imports-contract';

/** Vendix Print: enviar a imprimir y resolver una falla. */
const VENDIX_PRINT_PRINT = 'store:vendix_print:print';
/** QUI-1375: cada persona ve sus asistencias, sea cual sea su rol. */
const ATTENDANCE_SELF = 'store:attendance:self';

/**
 * QUI-1492 · Tarjeta de fidelidad: quien cobra la entrega, la lee y usa premios;
 * corregir sellos es del supervisor; configurarla, de dueño, administrador y
 * gerente. Misma lista en la migración 20270626090800_loyalty_permissions.
 */
export const LOYALTY_COUNTER_PERMISSIONS: readonly string[] = [
  'store:loyalty:read',
  'store:loyalty:enroll',
  'store:loyalty:redeem',
];
const LOYALTY_ADJUST = 'store:loyalty:adjust';

/**
 * permisos-roles F2 (12-dic-2026): permisos de LECTURA u operación que cada
 * rol base ya debía tener por su propósito y por los módulos que su panel por
 * defecto le muestra (sin ellos la pantalla respondía 403 o quedaba vacía).
 * Misma lista en la migración 20270313090000_role_permission_gaps_f2 y en
 * `src/domains/auth/role-permission-gaps-f2.spec.ts`. El recepcionista lleva
 * los suyos en LODGING_ROLE_PERMISSIONS.
 */
export const CASHIER_READ_GAPS_F2: readonly string[] = [
  'store:quotations:read',
  'store:quotations:read:one',
];

export const SUPERVISOR_READ_GAPS_F2: readonly string[] = [
  'store:customers:read',
  // NO store:analytics:read: también protege exportaciones XLSX masivas
  // (analytics.controller.ts). «Para decidir».
  'store:dispatch_routes:read',
  'store:dispatch_routes:read:one',
  'store:layaway:read',
  'store:quotations:read',
  'store:quotations:read:one',
  'store:product_options:read',
  'store:tables:read',
  'store:table_sessions:read',
  'store:kds:read',
  // El tablero KDS carga snapshot/stream (kitchen_fire:read; su único POST es
  // `preview`, que no persiste) y el turno abierto (kds_sessions:read, todo
  // GET). Iniciar, reenviar o cancelar platos y abrir turnos siguen fuera.
  'store:kitchen_fire:read',
  'store:kds_sessions:read',
  'store:menus:read',
  // NO store:settings:read: también abre los métodos de pago, el listado de
  // pagos y las cuentas bancarias de la tienda. «Para decidir» (Rafael).
  'store:business_hours:read',
];

export const EMPLOYEE_OPERATION_GAPS_F2: readonly string[] = [
  // NO store:settings:read: también abre los métodos de pago, el listado de
  // pagos y las cuentas bancarias de la tienda. «Para decidir» (Rafael).
  'store:inventory:stock_levels:read',
  'store:promotions:read',
  'store:product_options:read',
  'store:wallets:read',
  // NO store:customers:create: también abre la carga masiva y la importación
  // con IA de clientes (customers/bulk/*, bulk-import/customers/*,
  // customers/ai-import/*). Separarlas exige un permiso nuevo. «Para decidir».
  'store:reservations:create',
  'store:reservations:queue:read',
];

export const WAITER_READ_GAPS_F2: readonly string[] = [
  'store:menus:read',
  'store:kds:read',
  'store:kds_sessions:read',
  'store:categories:read',
  'store:brands:read',
  'store:product_options:read',
  'store:taxes:read',
  'store:promotions:read',
  // NO store:reservations:read: exporta un XLSX de hasta 10.000 reservas con
  // teléfono y abre los formularios con datos personales. «Para decidir».
];

export const MANUFACTURING_READ_GAPS_F2 = {
  plant_manager: ['store:products:read', 'store:inventory:locations:read'],
  production_planner: ['store:products:read', 'store:inventory:locations:read'],
  production_operator: ['store:products:read'],
} as const;

/** Saldos iniciales de cartera del Importador (u3-12). */
export const OPENING_PORTFOLIO_PERMISSIONS: readonly string[] = [
  'store:accounts_receivable:import_opening',
  'store:accounts_payable:import_opening',
];

export const FISCAL_SUPERVISOR_READ_GAPS_F2: readonly string[] = [
  // Tienda
  'invoicing:read',
  'store:accounting:journal_entries:read',
  'store:accounting:chart_of_accounts:read',
  'store:accounting:fiscal_periods:read',
  'store:accounting:account_mappings:read',
  // invoicing:read también descarga el PDF de UNA factura,
  // store/invoicing/:id/pdf, que genera y guarda el PDF la primera vez (S3 +
  // invoices.pdf_url); no altera numeración, estado DIAN ni valores.
  // NO store:accounting:reports:read: también exporta la bitácora fiscal de
  // Vex (GET store/vex-fiscal-log/export, XLSX con el usuario y los valores
  // antes/después de cada acción). Sin él el rol tampoco ve los reportes
  // contables (balance de prueba, balance general, estado de resultados,
  // libros mayor/auxiliar, documentos sin contabilizar, conciliación de
  // inventario). «Para decidir» (Rafael).
  'store:accounts_receivable:read',
  // POST accounts-payable/sweep-due (barre todas las tiendas) ya no va con
  // este permiso sino con store:accounts_payable:schedule, que el rol no tiene.
  'store:accounts_payable:read',
  // NO withholding:read: también abre GET
  // store/withholding-tax/certificates/employee/:employeeId (Formulario 220 de
  // cada empleado, con salario y deducciones por mes). Sin él el rol no abre
  // Retenciones de la tienda. «Para decidir» (Rafael).
  // NO exogenous:read ni organization:exogenous:read: la primera descarga de
  // reports/:id/download sube el archivo a S3 y guarda file_key, y
  // auxiliary/:year/download trae la hoja de nómina por empleado.
  // NO reports:financial:read (organización): consolidation/sessions/:id/export sube
  // un archivo a S3 en cada llamada. «Para decidir».
  'store:exogenous:config:read',
  'taxes:ica:read',
  // Nómina «Para decidir» (no van aquí):
  // - store:payroll:employees:read: POST :id/fiscal-profile/calculate-semester-rate
  //   reescribe la retención del empleado.
  // - store:payroll:runs:read y organization:payroll:runs:read: GET
  //   runs/:id/dian-status cambia el estado de la corrida y contabiliza
  //   retenciones; GET pila/generate y pila/flat-file anulan la planilla vigente.
  // - store:payroll:read: salarios por persona y 6 descargas XLSX/PDF
  //   (store/reports/payroll/*/export*).
  // - store:payroll:advances:read: GET advances y advances/:id marcan como
  //   `overdue` las cuotas vencidas (updateMany).
  // - payroll:read: descarga el desprendible PDF de cada persona
  //   (store/payroll/{items,settlements}/:id/payslip/pdf).
  // - organization:payroll:employees:read: listEmployees devuelve la fila
  //   completa de cada empleado de toda la organización (salario, cuenta
  //   bancaria, documento), igual que store:payroll:employees:read.
  'store:payroll:settlements:read',
  'store:payroll:novelties:read',
  'store:payroll:settings:read',
  // Organización
  'organization:accounting:chart_of_accounts:read',
  'organization:accounting:journal_entries:read',
  'organization:accounting:fiscal_periods:read',
  'organization:accounting:account_mappings:read',
  // NO organization:accounts_receivable:read ni organization:accounts_payable:read:
  // el menú Cartera de organización exige `cartera_dashboard`, que el panel por
  // defecto del rol no trae. «Para decidir».
  'organization:exogenous:config:read',
  'organization:taxes:ica:read',
  'organization:payroll:settlements:read',
  'organization:payroll:novelties:read',
];

/**
 * C5 (Parte C) — rol global `accountant` (Contador). Lectura completa de
 * contabilidad e impuestos y escritura del trabajo contable/tributario
 * (asientos, períodos, conciliación, presupuestos, activos, retenciones,
 * exógena, declaraciones y cierre). Lista literal: sin prefijos ni `includes`.
 * Excluidos a propósito (ver PENDING_DECISION.accountant): usuarios y roles,
 * suscripciones/planes/pagos, `store:settings:*` salvo la lectura de
 * identidad y estado fiscal (`store:settings:fiscal_data:read` y
 * `store:settings:fiscal_status:read`), escrituras de facturación, todo
 * `:delete`, la escritura de consolidación, escrituras de identidad/estado fiscal, escrituras de cuentas
 * y mapeos (#1836), cartera de pagos, nómina y `organization:*` salvo el par
 * de organización de la exógena (`organization:exogenous:read/preview`, reglas
 * de Luna del 13-dic: exógena, reportes financieros y `taxes:ica:report`
 * generan archivo en S3, pero son su trabajo).
 * Vex no cambia: sigue siendo de owner y admin.
 */
export const ACCOUNTANT_PERMISSIONS: readonly string[] = [
  ATTENDANCE_SELF,
  // Contabilidad · lectura
  'store:accounting:chart_of_accounts:read',
  'store:accounting:fiscal_periods:read',
  'store:accounting:account_mappings:read',
  'store:accounting:journal_entries:read',
  'store:accounting:bank_reconciliation:read',
  'store:accounting:budgets:read',
  // Estados consolidados (solo lectura; la exportación sube un XLSX a S3,
  // que es su trabajo según las reglas de Luna del 13-dic).
  'store:accounting:consolidation:read',
  'store:accounting:fixed_assets:read',
  'store:accounting:reports:read',
  // Reportes
  'store:reports:read',
  'reports:financial:read',
  // Retenciones, exógena e ICA · lectura
  'withholding:read',
  'exogenous:read',
  'store:exogenous:config:read',
  'taxes:ica:read',
  'store:taxes:read',
  // Operación fiscal · lectura
  'store:fiscal:dashboard:read',
  'store:fiscal:obligations:read',
  'store:fiscal:declarations:read',
  'store:fiscal:close:read',
  'store:fiscal:evidence:read',
  'store:fiscal:history:read',
  'store:fiscal:rules:read',
  'store:settings:fiscal_status:read',
  'store:settings:fiscal_data:read',
  // Facturación · solo lectura
  'invoicing:read',
  'invoicing:received:read',
  'invoicing:profiles:read',
  // Cartera · solo lectura
  'store:accounts_receivable:read',
  'store:accounts_payable:read',
  // Contabilidad · escritura del trabajo contable (sin :delete)
  'store:accounting:journal_entries:create',
  'store:accounting:journal_entries:update',
  'store:accounting:journal_entries:post',
  'store:accounting:journal_entries:void',
  'store:accounting:fiscal_periods:create',
  'store:accounting:fiscal_periods:update',
  'store:accounting:bank_reconciliation:create',
  'store:accounting:bank_reconciliation:update',
  'store:accounting:bank_reconciliation:reopen',
  'store:accounting:bank_reconciliation:approve_adjustments',
  'store:accounting:budgets:create',
  'store:accounting:budgets:update',
  // Activos fijos: el seed solo tiene `:write` (crea y edita; borrar es `:delete`).
  'store:accounting:fixed_assets:write',
  // Retenciones, exógena e ICA · escritura
  'withholding:write',
  'exogenous:write',
  'store:exogenous:config:write',
  'store:exogenous:preview',
  // Reglas de Luna (13-dic): el par de organización de la exógena (leer y
  // previsualizar). Genera archivo en S3, pero es su trabajo (C5).
  'organization:exogenous:read',
  'organization:exogenous:preview',
  'taxes:ica:report',
  // Operación fiscal · escritura (obligaciones, declaraciones, cierre, evidencia)
  'store:fiscal:obligations:write',
  'store:fiscal:declarations:write',
  'store:fiscal:close:write',
  'store:fiscal:evidence:write',
  // Impuestos de venta (sin :delete)
  'store:taxes:create',
  'store:taxes:update',
  // T37.5: aprobar en lista el impuesto de los productos (Excel y Vex).
  'store:products:taxes:approve',
];

/**
 * T37.5 y T37.7 (Rafael, 23-dic-2026): estas aprobaciones son solo del dueño y
 * del contador. Ni `admin` ni `manager` las reciben por sus filtros amplios.
 */
const OWNER_OR_ACCOUNTANT_ONLY: readonly string[] = [
  'store:products:taxes:approve',
  'store:accounting:bank_reconciliation:approve_adjustments',
];

export interface SeedPermissionsResult {
  permissionsCreated: number;
  rolesCreated: number;
  assignmentsCreated: number;
}

/**
 * Permisos de la superficie Vendix Platform (`platform:*`). Son de SISTEMA
 * (`is_system_permission = true`) y ningún rol compartido por los tenants los
 * hereda: los filtros permisivos de owner/admin/manager los excluyen con esta
 * función. Solo los portan super_admin (recibe todo) y el rol "Comercial
 * Vendix" de la org plataforma.
 */
export function isPlatformPermission(name: string): boolean {
  return name.startsWith('platform:');
}

/**
 * QUI-771: permisos del súper administrador (`superadmin:*`). Son de SISTEMA
 * (`is_system_permission = true`): esa marca es la barrera que impide a un rol
 * de organización recibirlos (`organization/roles`, ORG_PERM_001). Ojo: el
 * prefijo va SIN guion bajo, así que `includes('super_admin')` no lo alcanza.
 */
export function isSuperadminPermission(name: string): boolean {
  return name.startsWith('superadmin:');
}

export async function seedPermissionsAndRoles(
  prisma?: PrismaClient,
): Promise<SeedPermissionsResult> {
  const client = prisma || getPrismaClient();

  const permissions = [
    // Autenticación
    {
      name: 'auth.register.owner',
      description: 'Registrar propietario',
      path: '/api/auth/register-owner',
      method: 'POST',
    },
    {
      name: 'auth.register.customer',
      description: 'Registrar cliente',
      path: '/api/auth/register-customer',
      method: 'POST',
    },
    {
      name: 'auth.register.staff',
      description: 'Registrar personal',
      path: '/api/auth/register-staff',
      method: 'POST',
    },
    {
      name: 'auth.login',
      description: 'Iniciar sesión',
      path: '/api/auth/login',
      method: 'POST',
    },
    {
      name: 'auth.refresh',
      description: 'Refrescar token',
      path: '/api/auth/refresh',
      method: 'POST',
    },
    {
      name: 'auth.profile',
      description: 'Ver perfil',
      path: '/api/auth/profile',
      method: 'GET',
    },
    {
      name: 'auth.logout',
      description: 'Cerrar sesión',
      path: '/api/auth/logout',
      method: 'POST',
    },
    {
      name: 'auth.me',
      description: 'Obtener usuario actual',
      path: '/api/auth/me',
      method: 'GET',
    },
    {
      name: 'auth.verify.email',
      description: 'Verificar email',
      path: '/api/auth/verify-email',
      method: 'POST',
    },
    {
      name: 'auth.resend.verification',
      description: 'Reenviar verificación',
      path: '/api/auth/resend-verification',
      method: 'POST',
    },
    {
      name: 'auth.forgot.owner.password',
      description: 'Olvidé contraseña propietario',
      path: '/api/auth/forgot-owner-password',
      method: 'POST',
    },
    {
      name: 'auth.reset.owner.password',
      description: 'Restablecer contraseña propietario',
      path: '/api/auth/reset-owner-password',
      method: 'POST',
    },
    {
      name: 'auth.change.password',
      description: 'Cambiar contraseña',
      path: '/api/auth/change-password',
      method: 'POST',
    },
    {
      name: 'auth:sessions',
      description: 'Sesiones activas',
      path: '/api/auth/sessions',
      method: 'GET',
    },
    {
      name: 'auth.revoke.session',
      description: 'Revocar sesión',
      path: '/api/auth/sessions/:sessionId',
      method: 'DELETE',
    },
    {
      name: 'organization:onboarding:read',
      description: 'Ver estado de onboarding',
      path: '/api/organization/onboarding/status',
      method: 'GET',
    },
    {
      name: 'organization:onboarding:update',
      description: 'Actualizar/Completar onboarding',
      path: '/api/organization/onboarding/complete/:id',
      method: 'POST',
    },

    // Audit
    {
      name: 'organization:audit:read',
      description: 'Leer logs de auditoría',
      path: '/api/superadmin/admin/audit',
      method: 'GET',
    },

    // Domains
    {
      name: 'organization:domains:create',
      description: 'Crear dominios',
      path: '/api/organization/domains',
      method: 'POST',
    },
    {
      name: 'organization:domains:read',
      description: 'Leer dominios',
      path: '/api/organization/domains',
      method: 'GET',
    },
    {
      name: 'organization:domains:update',
      description: 'Actualizar dominios',
      path: '/api/organization/domains',
      method: 'PUT',
    },
    {
      name: 'organization:domains:delete',
      description: 'Eliminar dominios',
      path: '/api/organization/domains',
      method: 'DELETE',
    },
    {
      name: 'organization:domains:verify',
      description: 'Verificar dominios',
      path: '/api/organization/domains/verify',
      method: 'POST',
    },
    {
      name: 'organization:onboarding:update',
      description: 'Actualizar/Completar onboarding',
      path: '/api/organization/onboarding/complete',
      method: 'POST',
    },

    // Usuarios
    {
      name: 'organization:users:create',
      description: 'Crear usuario',
      path: '/api/organization/users',
      method: 'POST',
    },
    {
      name: 'organization:users:read',
      description: 'Leer usuarios (listado y detalle)',
      path: '/api/organization/users',
      method: 'GET',
    },
    {
      name: 'organization:users:update',
      description: 'Actualizar usuario',
      path: '/api/organization/users/:id',
      method: 'PATCH',
    },
    {
      name: 'organization:users:delete',
      description: 'Eliminar usuario',
      path: '/api/organization/users/:id',
      method: 'DELETE',
    },
    {
      name: 'organization:users:archive',
      description: 'Archivar usuario',
      path: '/api/organization/users/:id/archive',
      method: 'POST',
    },
    {
      name: 'organization:users:reactivate',
      description: 'Reactivar usuario',
      path: '/api/organization/users/:id/reactivate',
      method: 'POST',
    },
    {
      name: 'organization:users:verify-email',
      description: 'Verificar email de usuario',
      path: '/api/organization/users/:id/verify-email',
      method: 'POST',
    },
    {
      name: 'organization:users:reset-password',
      description: 'Restablecer contraseña de usuario',
      path: '/api/organization/users/:id/reset-password',
      method: 'POST',
    },

    // Usuario → Roles (QUI-72)
    //
    // Dirección que el nivel organización no tenía: administrar los roles DE un
    // usuario. Los handlers declaran estos nombres junto a
    // `organization:users:read` / `organization:users:update` como fallback
    // (PermissionsGuard usa semántica OR), así que sembrarlos REFINA la
    // autorización sin quitarle acceso a quien ya administra usuarios de la
    // organización.
    //
    // Los `path` conservan los placeholders del route pattern de Express
    // (`:userId`, `:roleId`) porque PermissionsGuard compara contra
    // `route.path`, no contra la URL concreta.
    {
      name: 'organization:users:roles:read',
      description: 'Leer los roles asignados a un usuario de la organización',
      path: '/api/organization/users/:userId/roles',
      method: 'GET',
    },
    {
      name: 'organization:users:roles:assign',
      description: 'Asignar un rol a un usuario de la organización',
      path: '/api/organization/users/:userId/roles/:roleId',
      method: 'POST',
    },
    {
      name: 'organization:users:roles:remove',
      description: 'Quitar un rol a un usuario de la organización',
      path: '/api/organization/users/:userId/roles/:roleId',
      method: 'DELETE',
    },

    // Organizaciones
    {
      name: 'organization:organizations:read',
      description: 'Leer organizaciones',
      path: '/api/organization/organizations',
      method: 'GET',
    },
    {
      name: 'organization:organizations:update',
      description: 'Actualizar organización',
      path: '/api/organization/organizations/:id',
      method: 'PATCH',
    },

    // Organizations Payment Policies (usado en store/payments)
    {
      name: 'organizations:read',
      description: 'Leer políticas de pago de organización',
      path: '/api/organizations/:organizationId/payment-policies',
      method: 'GET',
    },
    {
      name: 'organizations:update',
      description: 'Actualizar políticas de pago de organización',
      path: '/api/organizations/:organizationId/payment-policies',
      method: 'POST',
    },

    // Tiendas
    {
      name: 'organization:stores:create',
      description: 'Crear tienda',
      path: '/api/organization/stores',
      method: 'POST',
    },
    {
      name: 'organization:stores:read',
      description: 'Leer tiendas',
      path: '/api/organization/stores',
      method: 'GET',
    },
    {
      name: 'organization:stores:update',
      description: 'Actualizar tienda',
      path: '/api/organization/stores/:id',
      method: 'PATCH',
    },
    {
      name: 'organization:stores:delete',
      description: 'Eliminar tienda',
      path: '/api/organization/stores/:id',
      method: 'DELETE',
    },
    {
      name: 'organization:stores:settings:update',
      description: 'Actualizar configuración de tienda',
      path: '/api/organization/stores/:id/settings',
      method: 'PATCH',
    },

    // Clientes (Tienda)
    {
      name: 'store:customers:create',
      description: 'Crear cliente en tienda',
      path: '/api/store/customers',
      method: 'POST',
    },
    {
      name: 'store:customers:read',
      description: 'Leer clientes de tienda',
      path: '/api/store/customers',
      method: 'GET',
    },
    {
      name: 'store:customers:update',
      description: 'Actualizar cliente en tienda',
      path: '/api/store/customers/:id',
      method: 'PATCH',
    },
    {
      name: 'store:customers:delete',
      description: 'Eliminar cliente de tienda',
      path: '/api/store/customers/:id',
      method: 'DELETE',
    },

    // Productos
    //
    // OJO con este `path` raíz: `PermissionsGuard` resuelve con OR entre el
    // match por nombre y el match por ruta, y el match por ruta es
    // `currentPath.startsWith(permission.path)` (`permissions.guard.ts:48-57`).
    // Es decir, `store:products:create` (path raíz + POST) franquea CUALQUIER
    // ruta POST anidada bajo productos — `/bulk-edit`, `/bulk-edit/archive`, lo
    // que se añada mañana— y deja su `@Permissions(...)` en decorativo. Quien
    // exponga un POST anidado que deba exigir más que crear un producto tiene
    // que reforzar el permiso por nombre en el handler (ver
    // `products-bulk-edit.controller.ts: assertNamedPermission`).
    {
      name: 'store:products:create',
      description: 'Crear producto',
      path: '/api/store/products',
      method: 'POST',
    },
    {
      name: 'store:products:bulk:upload',
      description: 'Carga masiva de productos',
      path: '/api/store/products/bulk/upload/csv',
      method: 'POST',
    },
    {
      name: 'store:products:bulk:template',
      description: 'Descargar plantilla de carga masiva',
      path: '/api/store/products/bulk/template/download',
      method: 'GET',
    },
    {
      name: 'store:products:read',
      description: 'Leer productos',
      path: '/api/store/products',
      method: 'GET',
    },
    {
      name: 'store:products:read:one',
      description: 'Leer producto específico',
      path: '/api/store/products/:id',
      method: 'GET',
    },
    {
      name: 'store:products:read:store',
      description: 'Leer productos de tienda',
      path: '/api/store/products/store/:storeId',
      method: 'GET',
    },
    {
      name: 'store:products:read:slug',
      description: 'Leer producto por slug',
      path: '/api/store/products/slug/:slug/store/:storeId',
      method: 'GET',
    },
    {
      name: 'store:products:update',
      description: 'Actualizar producto',
      path: '/api/store/products/:id',
      method: 'PATCH',
    },
    {
      name: 'store:products:delete',
      description: 'Desactivar producto',
      path: '/api/store/products/:id/deactivate',
      method: 'PATCH',
    },
    {
      name: 'store:products:admin_delete',
      description: 'Eliminar producto (admin)',
      path: '/api/store/products/:id',
      method: 'DELETE',
    },
    {
      name: 'store:products:variants:create',
      description: 'Crear variante de producto',
      path: '/api/store/products/:id/variants',
      method: 'POST',
    },
    {
      name: 'store:products:variants:update',
      description: 'Actualizar variante de producto',
      path: '/api/store/products/variants/:variantId',
      method: 'PATCH',
    },
    {
      name: 'store:products:variants:delete',
      description: 'Eliminar variante de producto',
      path: '/api/store/products/variants/:variantId',
      method: 'DELETE',
    },
    {
      name: 'store:products:images:add',
      description: 'Agregar imagen a producto',
      path: '/api/store/products/:id/images',
      method: 'POST',
    },
    {
      name: 'store:products:images:remove',
      description: 'Eliminar imagen de producto',
      path: '/api/store/products/images/:imageId',
      method: 'DELETE',
    },
    {
      name: 'store:products:apply_pricing_tier',
      description:
        'Aplicar tarifa de precios (multi-tarifa) en POS/órdenes/cotizaciones',
      path: '/api/store/products/apply-pricing-tier',
      method: 'POST',
    },
    // QUI-567. Permiso PROPIO, deliberadamente NO se reutiliza
    // `store:products:update`: editar 100 productos de un tajo tiene otro
    // impacto operativo que editar uno. Un cajero/empleado puede corregir un
    // producto suelto sin poder reconfigurar el catálogo entero.
    //
    // La ruta declarada cubre también `/bulk-edit/preview` porque
    // `PermissionsGuard` hace `currentPath.startsWith(permission.path)`.
    {
      name: 'store:products:bulk_update',
      description: 'Edición masiva de productos (preview y aplicación)',
      path: '/api/store/products/bulk-edit',
      method: 'POST',
    },
    // T37.5: aprobar cambios de impuestos en lista. La edición masiva sola no basta.
    {
      name: 'store:products:taxes:approve',
      description:
        'Aprobar cambios de impuestos de varios productos (Excel, Vex y edición masiva)',
      path: '/api/store/products/taxes/excel/apply',
      method: 'POST',
    },

    // Hotelería (H0.2): tipos de habitación y, después, habitaciones.
    {
      name: 'store:lodging:inventory:read',
      description: 'Ver tipos de habitación y habitaciones del hotel',
      path: '/api/store/hospitality/unit-types',
      method: 'GET',
    },
    {
      name: 'store:lodging:inventory:write',
      description: 'Crear y editar tipos de habitación y habitaciones del hotel',
      path: '/api/store/hospitality/unit-types',
      method: 'POST',
    },
    // Hotelería (H0.5): resto de permisos `store:lodging:*` (plan §3.4). Los
    // roles base `receptionist` y `housekeeper` los reciben por lista explícita
    // (`LODGING_ROLE_PERMISSIONS`); owner/admin/manager por prefijo `store:`.
    {
      name: 'store:lodging:rates:read',
      description: 'Ver planes de tarifa, temporadas y restricciones del hotel',
      path: '/api/store/hospitality/rates',
      method: 'GET',
    },
    {
      name: 'store:lodging:rates:write',
      description: 'Crear y editar tarifas, temporadas y restricciones del hotel',
      path: '/api/store/hospitality/rates',
      method: 'POST',
    },
    {
      name: 'store:lodging:reservations:read',
      description: 'Ver reservas del hotel',
      path: '/api/store/hospitality/reservations',
      method: 'GET',
    },
    {
      name: 'store:lodging:reservations:write',
      description: 'Crear, modificar y cancelar reservas del hotel',
      path: '/api/store/hospitality/reservations',
      method: 'POST',
    },
    {
      name: 'store:lodging:front_desk:operate',
      description: 'Operar la recepción: check-in, check-out y asignación de habitación',
      path: '/api/store/hospitality/front-desk',
      method: 'POST',
    },
    {
      name: 'store:lodging:folio:charge',
      description: 'Cargar noches y consumos a la cuenta del huésped',
      path: '/api/store/hospitality/folios/charges',
      method: 'POST',
    },
    {
      name: 'store:lodging:folio:close',
      description: 'Cerrar la cuenta del huésped y cobrar el saldo',
      path: '/api/store/hospitality/folios/close',
      method: 'POST',
    },
    {
      // H3.7 / D11 — dedicated review before the folio invoice; any user the
      // owner grants it (accountant or another person), not a fixed role.
      name: 'store:lodging:folio:verify',
      description: 'Verificar el folio antes de emitir su factura',
      path: '/api/store/hospitality/folios/verify',
      method: 'POST',
    },
    {
      name: 'store:lodging:housekeeping:read',
      description: 'Ver el estado de limpieza y las tareas de habitaciones',
      path: '/api/store/hospitality/housekeeping',
      method: 'GET',
    },
    {
      name: 'store:lodging:housekeeping:operate',
      description: 'Actualizar el estado de limpieza y las tareas de habitaciones',
      path: '/api/store/hospitality/housekeeping',
      method: 'POST',
    },
    {
      // H5.2 — head housekeeper: sees every task of the day and assigns the
      // rooms to each housekeeper (who only sees her own).
      name: 'store:lodging:housekeeping:assign',
      description: 'Asignar las tareas de limpieza del día a las camareras',
      path: '/api/store/hospitality/housekeeping/tasks',
      method: 'GET',
    },
    {
      name: 'store:lodging:compliance:operate',
      description: 'Registrar huéspedes ante TRA y SIRE',
      path: '/api/store/hospitality/compliance',
      method: 'POST',
    },
    {
      name: 'store:lodging:channels:manage',
      description: 'Gestionar canales de venta del hotel',
      path: '/api/store/hospitality/channels',
      method: 'POST',
    },
    {
      // H7.1 — night audit: close the business day (the night auditor is a
      // receptionist) and reopen a closed one (owner/admin/manager).
      name: 'store:lodging:night_audit:close',
      description: 'Cerrar el día de negocio del hotel (auditoría nocturna)',
      path: '/api/store/hospitality/night-audit/close',
      method: 'POST',
    },
    {
      name: 'store:lodging:night_audit:reopen',
      description: 'Reabrir un día de negocio cerrado del hotel',
      path: '/api/store/hospitality/night-audit/reopen',
      method: 'POST',
    },
    {
      name: 'store:lodging:reports:read',
      description: 'Ver reportes del hotel',
      path: '/api/store/hospitality/reports',
      method: 'GET',
    },
    // Tarifas de Precios (CRUD multi-tarifa)
    {
      name: 'store:price-tiers:read',
      description: 'Listar tarifas de precios de la tienda',
      path: '/api/store/price-tiers',
      method: 'GET',
    },
    {
      name: 'store:price-tiers:create',
      description: 'Crear tarifa de precios',
      path: '/api/store/price-tiers',
      method: 'POST',
    },
    {
      name: 'store:price-tiers:update',
      description: 'Actualizar tarifa de precios',
      path: '/api/store/price-tiers/:id',
      method: 'PATCH',
    },
    {
      name: 'store:price-tiers:delete',
      description: 'Eliminar tarifa de precios',
      path: '/api/store/price-tiers/:id',
      method: 'DELETE',
    },

    // Recetas / BOM (Restaurant Suite — Fase B)
    {
      name: 'store:recipes:read',
      description: 'Listar recetas (BOM) de la tienda',
      path: '/api/store/recipes',
      method: 'GET',
    },
    {
      name: 'store:recipes:create',
      description: 'Crear receta (BOM)',
      path: '/api/store/recipes',
      method: 'POST',
    },
    {
      name: 'store:recipes:update',
      description: 'Actualizar receta (BOM) o sus componentes',
      path: '/api/store/recipes/:id',
      method: 'PATCH',
    },
    {
      name: 'store:recipes:delete',
      description: 'Desactivar receta (BOM)',
      path: '/api/store/recipes/:id',
      method: 'DELETE',
    },

    // Production Orders / Sub-recipe batch stock (Restaurant Suite — Fase C)
    {
      name: 'store:production_orders:read',
      description: 'Listar órdenes de producción de la tienda',
      path: '/api/store/production-orders',
      method: 'GET',
    },
    {
      name: 'store:production_orders:create',
      description: 'Crear orden de producción (sub-receta en lote)',
      path: '/api/store/production-orders',
      method: 'POST',
    },
    {
      name: 'store:production_orders:update',
      description:
        'Iniciar/completar/cancelar/editar orden de producción (consume stock + genera stock del producto preparado)',
      path: '/api/store/production-orders/:id',
      method: 'PATCH',
    },

    // Manufactura (MVP): fórmulas, órdenes de producción y configuración de planta
    {
      name: 'store:manufacturing:formulas:read',
      description: 'Listar y consultar fórmulas de manufactura (costo y explosión)',
      path: '/api/store/manufacturing/formulas',
      method: 'GET',
    },
    {
      name: 'store:manufacturing:formulas:create',
      description: 'Crear fórmula de manufactura',
      path: '/api/store/manufacturing/formulas',
      method: 'POST',
    },
    {
      name: 'store:manufacturing:formulas:update',
      description: 'Actualizar fórmula de manufactura',
      path: '/api/store/manufacturing/formulas/:id',
      method: 'PATCH',
    },
    {
      name: 'store:manufacturing:formulas:delete',
      description: 'Archivar fórmula de manufactura',
      path: '/api/store/manufacturing/formulas/:id',
      method: 'DELETE',
    },
    {
      name: 'store:manufacturing:orders:read',
      description: 'Listar y consultar órdenes de producción de manufactura (incluye faltantes)',
      path: '/api/store/manufacturing/orders',
      method: 'GET',
    },
    {
      name: 'store:manufacturing:orders:create',
      description: 'Crear orden de producción de manufactura',
      path: '/api/store/manufacturing/orders',
      method: 'POST',
    },
    {
      name: 'store:manufacturing:orders:update',
      description: 'Editar, lanzar, iniciar, completar o cancelar orden de producción de manufactura',
      path: '/api/store/manufacturing/orders/:id',
      method: 'PATCH',
    },
    {
      name: 'store:manufacturing:settings:read',
      description: 'Consultar configuración de planta de manufactura',
      path: '/api/store/manufacturing/settings',
      method: 'GET',
    },
    {
      name: 'store:manufacturing:settings:update',
      description: 'Actualizar configuración de planta de manufactura',
      path: '/api/store/manufacturing/settings',
      method: 'PATCH',
    },

    // Kitchen Fire (Restaurant Suite — Fase D)
    // Fire-to-kitchen consume + COGS auto-entry seam.
    {
      name: 'store:kitchen_fire:create',
      description:
        'Enviar items de orden a cocina (consume inventario de insumos + crea ticket + emite COGS)',
      path: '/api/store/kitchen-fire',
      method: 'POST',
    },
    {
      name: 'store:kitchen_fire:read',
      description: 'Listar/consultar tickets de cocina (KDS)',
      path: '/api/store/kitchen-fire/tickets',
      method: 'GET',
    },
    {
      name: 'store:kitchen_fire:update',
      description:
        'Actualizar estado de ticket de cocina (in_preparation / ready / delivered / cancelled)',
      path: '/api/store/kitchen-fire/tickets/:id',
      method: 'PATCH',
    },
    // Permisos finos de cancelación y reenvío de comandas/tickets KDS —
    // owner/admin (/manager por catch-all `store:`) los heredan
    // automáticamente; waiter/kitchen/cashier/carrier usan listas explícitas
    // y quedan en deny-by-default (no se agregan ahí).
    {
      name: 'store:kitchen_fire:cancel',
      description:
        'Cancelar ticket de cocina (comanda) — solo owner/admin (revierte sin re-consumir inventario)',
      path: '/api/store/kitchen-fire/tickets/:id/cancel',
      method: 'POST',
    },
    {
      name: 'store:kitchen_fire:resend',
      description:
        'Rehacer/reenviar comanda a cocina (respeta decision reuse/waste) — solo owner/admin',
      path: '/api/store/kitchen-fire/resend',
      method: 'POST',
    },

    // Tables (mesas) + Table Sessions (cuenta abierta) — Restaurant Suite — Fase E
    {
      name: 'store:tables:read',
      description: 'Listar/consultar mesas y mapa de mesas de la tienda',
      path: '/api/store/tables',
      method: 'GET',
    },
    {
      name: 'store:tables:create',
      description: 'Crear mesa en la tienda',
      path: '/api/store/tables',
      method: 'POST',
    },
    {
      name: 'store:tables:update',
      description: 'Actualizar mesa (nombre, zona, capacidad, layout)',
      path: '/api/store/tables/:id',
      method: 'PATCH',
    },
    {
      name: 'store:tables:delete',
      description: 'Eliminar mesa de la tienda',
      path: '/api/store/tables/:id',
      method: 'DELETE',
    },
    {
      name: 'store:table_sessions:read',
      description: 'Consultar sesiones de mesa (cuenta abierta)',
      path: '/api/store/table-sessions/:id',
      method: 'GET',
    },
    {
      name: 'store:table_sessions:create',
      description:
        'Abrir sesión de mesa (crea orden draft y vincula table_session)',
      path: '/api/store/table-sessions',
      method: 'POST',
    },
    {
      name: 'store:table_sessions:update',
      description:
        'Agregar/quitar items, dividir cuenta (split) y cerrar sesión de mesa',
      path: '/api/store/table-sessions/:id',
      method: 'PATCH',
    },

    // Menus / Carta pública (Restaurant Suite — Fase G)
    {
      name: 'store:menus:read',
      description: 'Listar/consultar menús (carta) de la tienda',
      path: '/api/store/menus',
      method: 'GET',
    },
    {
      name: 'store:menus:create',
      description: 'Crear menú (carta) de la tienda',
      path: '/api/store/menus',
      method: 'POST',
    },
    {
      name: 'store:menus:update',
      description: 'Actualizar menú o sus secciones/items/ventanas',
      path: '/api/store/menus/:id',
      method: 'PATCH',
    },
    {
      name: 'store:menus:delete',
      description: 'Desactivar menú de la tienda',
      path: '/api/store/menus/:id',
      method: 'DELETE',
    },
    {
      name: 'store:menu_engineering:read',
      description:
        'Ingeniería de menú (clasificación estrella/caballo/puzzle/perro)',
      path: '/api/store/menus/engineering-report',
      method: 'GET',
    },

    // Membresías — Planes / Membresías / Accesos (núcleo de membresía genérico)
    {
      name: 'store:membership_plans:read',
      description: 'Ver planes de membresía',
      path: '/api/store/memberships/plans',
      method: 'GET',
    },
    {
      name: 'store:membership_plans:create',
      description: 'Crear plan de membresía',
      path: '/api/store/memberships/plans',
      method: 'POST',
    },
    {
      name: 'store:membership_plans:update',
      description: 'Actualizar plan de membresía',
      path: '/api/store/memberships/plans/:id',
      method: 'PATCH',
    },
    {
      name: 'store:membership_plans:delete',
      description: 'Eliminar plan de membresía',
      path: '/api/store/memberships/plans/:id',
      method: 'DELETE',
    },
    {
      name: 'store:memberships:read',
      description: 'Ver membresías',
      path: '/api/store/memberships',
      method: 'GET',
    },
    {
      name: 'store:memberships:create',
      description: 'Crear membresías',
      path: '/api/store/memberships',
      method: 'POST',
    },
    {
      name: 'store:memberships:bulk_import',
      description: 'Carga masiva de socios por escaneo IA de documentos',
      path: '/api/store/memberships/bulk-scan',
      method: 'POST',
    },
    {
      name: 'store:memberships:update',
      description: 'Actualizar membresías',
      path: '/api/store/memberships/:id',
      method: 'PATCH',
    },
    {
      name: 'store:memberships:delete',
      description: 'Eliminar (soft-delete) membresías terminales',
      path: '/api/store/memberships/:id',
      method: 'DELETE',
    },
    {
      name: 'store:membership_access:read',
      description: 'Ver accesos de membresía',
      path: '/api/store/memberships/access',
      method: 'GET',
    },
    {
      name: 'store:membership_access:create',
      description: 'Registrar accesos de membresía',
      path: '/api/store/memberships/access',
      method: 'POST',
    },
    {
      name: 'store:membership_access:update',
      description: 'Gestionar accesos de membresía',
      path: '/api/store/memberships/access/:id',
      method: 'PATCH',
    },

    // Órdenes
    {
      name: 'store:orders:create',
      description: 'Crear orden',
      path: '/api/store/orders',
      method: 'POST',
    },
    {
      name: 'store:orders:read',
      description: 'Leer órdenes',
      path: '/api/store/orders',
      method: 'GET',
    },
    {
      name: 'store:orders:read:one',
      description: 'Leer orden específica',
      path: '/api/store/orders/:id',
      method: 'GET',
    },
    {
      name: 'store:orders:update',
      description: 'Actualizar orden',
      path: '/api/store/orders/:id',
      method: 'PATCH',
    },
    // QUI-1284: corregir el vendedor cambia a quién se le atribuye la venta.
    // Solo los roles que ya administran usuarios (owner/admin).
    {
      name: 'store:orders:seller:update',
      description: 'Corregir el vendedor de una orden',
      path: '/api/store/orders/:id/seller',
      method: 'PATCH',
    },
    {
      name: 'store:orders:delete',
      description: 'Eliminar orden',
      path: '/api/store/orders/:id',
      method: 'DELETE',
    },
    // QUI-599. Permisos PROPIOS de operaciones masivas, deliberadamente NO
    // se reutilizan `store:orders:update` ni `store:orders:read`: transicionar
    // 100 órdenes de un tajo (finalizar, enviar, cancelar) tiene otro impacto
    // operativo y otra traza de auditoría que operar una. Un cajero/empleado
    // puede corregir una orden suelta sin poder cerrar 100 a la vez.
    //
    // `bulk_update` cubre las acciones de escritura en lote (transición de
    // estado, asignación a ruta de despacho) y `bulk_print` cubre la
    // generación del PDF multi-página. La separación sigue el mismo criterio
    // que `store:dispatch_notes:create` vs `store:dispatch_notes:print`.
    //
    // La ruta declarada cubre también `/bulk/transition`, `/bulk/assign-route`
    // y `/bulk/print` porque `PermissionsGuard` hace
    // `currentPath.startsWith(permission.path)`. El controller refuerza por
    // nombre con `assertNamedPermission` (ver `orders-bulk.controller.ts`),
    // igual que `products-bulk-edit.controller.ts`.
    {
      name: 'store:orders:bulk_update',
      description:
        'Operaciones masivas de escritura sobre órdenes (transición de estado, asignación a ruta)',
      path: '/api/store/orders/bulk',
      method: 'POST',
    },
    {
      name: 'store:orders:bulk_print',
      description: 'Impresión masiva de órdenes (PDF multi-página)',
      path: '/api/store/orders/bulk/print',
      method: 'POST',
    },

    // Cotizaciones
    {
      name: 'store:quotations:create',
      description: 'Crear cotización',
      path: '/api/store/quotations',
      method: 'POST',
    },
    {
      name: 'store:quotations:read',
      description: 'Leer cotizaciones',
      path: '/api/store/quotations',
      method: 'GET',
    },
    {
      name: 'store:quotations:read:one',
      description: 'Leer cotización específica',
      path: '/api/store/quotations/:id',
      method: 'GET',
    },
    {
      name: 'store:quotations:update',
      description: 'Actualizar cotización',
      path: '/api/store/quotations/:id',
      method: 'PATCH',
    },
    {
      name: 'store:quotations:delete',
      description: 'Eliminar cotización',
      path: '/api/store/quotations/:id',
      method: 'DELETE',
    },
    {
      name: 'store:quotations:convert',
      description: 'Convertir cotización a orden',
      path: '/api/store/quotations/:id/convert',
      method: 'POST',
    },

    // Contratos de obra (A.2, ADR-02, ERR-03) — el controlador llega en C.1;
    // el seed se adelanta para que el contrato de permisos exista antes que
    // el primer endpoint. El gating por industria lo aplica
    // `ConstructionIndustryGuard` (403 CONTRACT_INDUSTRY_001); estos permisos
    // controlan QUIEN dentro de una constructora opera cada accion.
    // Owner/admin/manager los heredan por los filtros catch-all del seed
    // (`store:` / no-superadmin), sin listas explicitas que mantener.
    {
      name: 'store:contracts:create',
      description: 'Crear contrato desde cotización aceptada',
      path: '/api/store/contracts/from-quotation/:id',
      method: 'POST',
    },
    {
      name: 'store:contracts:read',
      description: 'Leer contratos',
      path: '/api/store/contracts',
      method: 'GET',
    },
    {
      name: 'store:contracts:read:one',
      description: 'Leer contrato específico',
      path: '/api/store/contracts/:id',
      method: 'GET',
    },
    {
      name: 'store:contracts:update',
      description: 'Actualizar estado del contrato',
      path: '/api/store/contracts/:id',
      method: 'PATCH',
    },

    // Planes Separé (Layaway)
    {
      name: 'store:layaway:create',
      description: 'Crear plan separé y registrar pagos',
      path: '/api/store/layaway',
      method: 'POST',
    },
    {
      name: 'store:layaway:read',
      description: 'Leer planes separé y estadísticas',
      path: '/api/store/layaway',
      method: 'GET',
    },
    {
      name: 'store:layaway:update',
      description: 'Modificar cuotas, cancelar o completar planes separé',
      path: '/api/store/layaway/:id',
      method: 'PATCH',
    },

    // Créditos
    {
      name: 'store:credits:create',
      description: 'Crear créditos y registrar pagos de cuotas',
      path: '/api/store/credits',
      method: 'POST',
    },
    {
      name: 'store:credits:read',
      description: 'Leer créditos, estadísticas y reportes',
      path: '/api/store/credits',
      method: 'GET',
    },
    {
      name: 'store:credits:update',
      description: 'Perdonar cuotas y cancelar créditos',
      path: '/api/store/credits/:id',
      method: 'PATCH',
    },

    // Reservas
    {
      name: 'store:reservations:create',
      description: 'Crear reserva',
      path: '/api/store/reservations',
      method: 'POST',
    },
    {
      name: 'store:reservations:read',
      description: 'Ver reservas',
      path: '/api/store/reservations',
      method: 'GET',
    },
    {
      name: 'store:reservations:read:one',
      description: 'Ver detalle de reserva',
      path: '/api/store/reservations/:id',
      method: 'GET',
    },
    {
      name: 'store:reservations:update',
      description: 'Actualizar reserva',
      path: '/api/store/reservations/:id',
      method: 'PATCH',
    },
    {
      name: 'store:reservations:delete',
      description: 'Eliminar reserva',
      path: '/api/store/reservations/:id',
      method: 'DELETE',
    },

    // Pedidos programados (venta por encargo). owner/admin/manager los heredan
    // por el prefijo `store:`.
    {
      name: 'store:scheduled_orders:read',
      description: 'Ver agenda de pedidos programados',
      path: '/api/store/scheduled-orders',
      method: 'GET',
    },
    {
      name: 'store:scheduled_orders:create',
      description: 'Programar pedidos',
      path: '/api/store/scheduled-orders',
      method: 'POST',
    },
    {
      name: 'store:scheduled_orders:update',
      description: 'Cambiar estado de pedidos programados y excepciones de agenda',
      path: '/api/store/scheduled-orders/:id/status',
      method: 'PATCH',
    },
    {
      name: 'store:scheduled_orders:reschedule',
      description: 'Reprogramar pedidos programados',
      path: '/api/store/scheduled-orders/:id/reschedule',
      method: 'PATCH',
    },
    // QUI-1015: owner/admin only (manager is excluded in its filter below). The
    // cancel flow checks it by name; the path only keeps [path, method] unique.
    {
      name: 'store:scheduled_orders:override_retention',
      description: 'Ajustar la retención del anticipo al cancelar un pedido programado',
      path: '/api/store/scheduled-orders/retention-override',
      method: 'POST',
    },
    // Adiciones de producto
    {
      name: 'store:product_options:read',
      description: 'Ver grupos de adiciones',
      path: '/api/store/product-option-groups',
      method: 'GET',
    },
    {
      name: 'store:product_options:manage',
      description: 'Crear y editar grupos de adiciones',
      path: '/api/store/product-option-groups',
      method: 'POST',
    },
    {
      name: 'store:reservations:schedules:manage',
      description: 'Gestionar horarios de servicio',
      path: '/api/store/reservations/schedules/service/:productId',
      method: 'PUT',
    },
    {
      name: 'store:reservations:send_confirmation',
      description: 'Disparar solicitud de confirmación al cliente (doble validación)',
      path: '/api/store/reservations/:id/send-confirmation',
      method: 'POST',
    },
    {
      name: 'store:reservations:queue:read',
      description: 'Leer la cola inteligente de reservas',
      path: '/api/store/reservations/queue',
      method: 'GET',
    },
    {
      name: 'store:reservations:check_in:client',
      description: 'Self check-in del cliente (botón Estoy en sala)',
      path: '/api/store/reservations/:id/check-in',
      method: 'POST',
    },
    {
      name: 'store:reservations:close_with_balance',
      description: 'Cerrar una atención de estación dejando el saldo por cobrar',
      path: '/api/store/service-sessions/:id/close-pending',
      method: 'POST',
    },
    {
      name: 'store:reservations:cancel_session',
      description: 'Cancelar una atención de estación decidiendo qué pasa con el anticipo',
      path: '/api/store/service-sessions/:id/cancel',
      method: 'POST',
    },

    // ===== Business hours (appointment redesign phase 1) =====
    {
      name: 'store:business_hours:read',
      description: 'Leer horario maestro de la tienda',
      path: '/api/store/business-hours',
      method: 'GET',
    },
    {
      name: 'store:business_hours:write',
      description: 'Editar horario maestro de la tienda (PUT batch)',
      path: '/api/store/business-hours',
      method: 'PUT',
    },

    // Remisiones
    {
      name: 'store:dispatch_notes:create',
      description: 'Crear remisión',
      path: '/api/store/dispatch-notes',
      method: 'POST',
    },
    {
      name: 'store:dispatch_notes:read',
      description: 'Leer remisiones',
      path: '/api/store/dispatch-notes',
      method: 'GET',
    },
    {
      name: 'store:dispatch_notes:read:one',
      description: 'Leer remisión específica',
      path: '/api/store/dispatch-notes/:id',
      method: 'GET',
    },
    {
      name: 'store:dispatch_notes:update',
      description: 'Actualizar remisión',
      path: '/api/store/dispatch-notes/:id',
      method: 'PATCH',
    },
    {
      name: 'store:dispatch_notes:delete',
      description: 'Eliminar remisión',
      path: '/api/store/dispatch-notes/:id',
      method: 'DELETE',
    },
    {
      name: 'store:dispatch_notes:confirm',
      description: 'Confirmar remisión',
      path: '/api/store/dispatch-notes/:id/confirm',
      method: 'POST',
    },
    {
      name: 'store:dispatch_notes:deliver',
      description: 'Entregar remisión',
      path: '/api/store/dispatch-notes/:id/deliver',
      method: 'POST',
    },
    {
      name: 'store:dispatch_notes:void',
      description: 'Anular remisión',
      path: '/api/store/dispatch-notes/:id/void',
      method: 'POST',
    },
    {
      name: 'store:dispatch_notes:invoice',
      description: 'Facturar remisión',
      path: '/api/store/dispatch-notes/:id/invoice',
      method: 'POST',
    },
    {
      name: 'store:dispatch_notes:print',
      description: 'Imprimir PDF de remisión',
      path: '/api/store/dispatch-notes/:id/pdf',
      method: 'POST',
    },

    // Planillas de Despacho (Rutas DSD)
    {
      name: 'store:dispatch_routes:create',
      description: 'Crear planilla de despacho',
      path: '/api/store/dispatch-routes',
      method: 'POST',
    },
    {
      name: 'store:dispatch_routes:read',
      description: 'Leer planillas de despacho',
      path: '/api/store/dispatch-routes',
      method: 'GET',
    },
    {
      name: 'store:dispatch_routes:read:one',
      description: 'Leer planilla específica',
      path: '/api/store/dispatch-routes/:id',
      method: 'GET',
    },
    {
      name: 'store:dispatch_routes:update',
      description: 'Actualizar planilla',
      path: '/api/store/dispatch-routes/:id',
      method: 'PATCH',
    },
    {
      name: 'store:dispatch_routes:delete',
      description: 'Eliminar planilla',
      path: '/api/store/dispatch-routes/:id',
      method: 'DELETE',
    },
    {
      name: 'store:dispatch_routes:dispatch',
      description: 'Despachar planilla',
      path: '/api/store/dispatch-routes/:id/dispatch',
      method: 'POST',
    },
    {
      name: 'store:dispatch_routes:settle',
      description: 'Liquidar/iniciar parada de planilla',
      path: '/api/store/dispatch-routes/:id/stops/:stopId/settle',
      method: 'POST',
    },
    {
      name: 'store:dispatch_routes:release_stop',
      description: 'Liberar parada para reasignación',
      path: '/api/store/dispatch-routes/:id/stops/:stopId/release',
      method: 'POST',
    },
    {
      name: 'store:dispatch_routes:close',
      description: 'Cerrar planilla y cuadrar recaudo',
      path: '/api/store/dispatch-routes/:id/close',
      method: 'POST',
    },
    {
      name: 'store:dispatch_routes:void',
      description: 'Anular planilla',
      path: '/api/store/dispatch-routes/:id/void',
      method: 'POST',
    },
    {
      name: 'store:dispatch_routes:print',
      description: 'Imprimir PDF de planilla',
      path: '/api/store/dispatch-routes/:id/pdf',
      method: 'POST',
    },

    // Flota (Vehículos de despacho)
    {
      name: 'store:dispatch_fleet:create',
      description: 'Crear vehículo de flota',
      path: '/api/store/vehicles',
      method: 'POST',
    },
    {
      name: 'store:dispatch_fleet:read',
      description: 'Leer vehículos de flota',
      path: '/api/store/vehicles',
      method: 'GET',
    },
    {
      name: 'store:dispatch_fleet:update',
      description: 'Actualizar vehículo de flota',
      path: '/api/store/vehicles/:id',
      method: 'PATCH',
    },
    {
      name: 'store:dispatch_fleet:delete',
      description: 'Eliminar vehículo de flota',
      path: '/api/store/vehicles/:id',
      method: 'DELETE',
    },

    // Repartidor (Carrier / Conductor de planillas DSD)
    {
      name: 'store:carrier:pool:read',
      description: 'Ver pool de planillas disponibles para autoasignar (carrier)',
      path: '/api/store/carrier/pool',
      method: 'GET',
    },
    {
      name: 'store:carrier:claim',
      description: 'Autoasignar/aceptar planilla desde el pool (carrier)',
      path: '/api/store/carrier/claim',
      method: 'POST',
    },
    {
      name: 'store:carrier:route:read',
      description: 'Ver planillas asignadas al carrier',
      path: '/api/store/carrier/routes',
      method: 'GET',
    },
    {
      name: 'store:carrier:dispatch',
      description: 'Despachar planilla autoasignada (carrier)',
      path: '/api/store/carrier/routes/:id/dispatch',
      method: 'POST',
    },
    {
      name: 'store:carrier:settle',
      description: 'Liquidar parada de planilla (carrier)',
      path: '/api/store/carrier/routes/:id/stops/:stopId/settle',
      method: 'POST',
    },
    {
      name: 'store:carrier:release',
      description: 'Liberar parada no entregada (carrier)',
      path: '/api/store/carrier/routes/:id/stops/:stopId/release',
      method: 'POST',
    },
    {
      name: 'store:carrier:close',
      description: 'Cerrar/cuadrar planilla al regresar (carrier)',
      path: '/api/store/carrier/routes/:id/close',
      method: 'POST',
    },
    {
      name: 'store:carrier:stop:read',
      description: 'Ver detalle de una parada de la planilla (carrier)',
      path: '/api/store/carrier/route/stops/:stopId',
      method: 'GET',
    },
    {
      name: 'store:carrier:stop:update_address',
      description: 'Editar la dirección de entrega de una parada (carrier)',
      path: '/api/store/carrier/route/stops/:stopId/address',
      method: 'PATCH',
    },

    // Categorías
    {
      name: 'store:categories:create',
      description: 'Crear categoría',
      path: '/api/store/categories',
      method: 'POST',
    },
    {
      name: 'store:categories:read',
      description: 'Leer categorías',
      path: '/api/store/categories',
      method: 'GET',
    },
    {
      name: 'store:categories:read:one',
      description: 'Leer categoría específica',
      path: '/api/store/categories/:id',
      method: 'GET',
    },
    {
      name: 'store:categories:update',
      description: 'Actualizar categoría',
      path: '/api/store/categories/:id',
      method: 'PATCH',
    },
    {
      name: 'store:categories:delete',
      description: 'Eliminar categoría',
      path: '/api/store/categories/:id',
      method: 'DELETE',
    },

    // Cupones
    {
      name: 'store:coupons:create',
      description: 'Crear cupón',
      path: '/api/store/coupons',
      method: 'POST',
    },
    {
      name: 'store:coupons:read',
      description: 'Leer cupones',
      path: '/api/store/coupons',
      method: 'GET',
    },
    {
      name: 'store:coupons:read:one',
      description: 'Leer cupón específico',
      path: '/api/store/coupons/:id',
      method: 'GET',
    },
    {
      name: 'store:coupons:update',
      description: 'Actualizar cupón',
      path: '/api/store/coupons/:id',
      method: 'PATCH',
    },
    {
      name: 'store:coupons:delete',
      description: 'Eliminar cupón',
      path: '/api/store/coupons/:id',
      method: 'DELETE',
    },
    {
      name: 'store:coupons:validate',
      description: 'Validar cupón',
      path: '/api/store/coupons/validate',
      method: 'POST',
    },

    // Anuncios
    {
      name: 'store:marketing_anuncios:create',
      description: 'Crear anuncio con IA',
      path: '/api/store/marketing/ad-creatives',
      method: 'POST',
    },
    {
      name: 'store:marketing_anuncios:read',
      description: 'Leer anuncios',
      path: '/api/store/marketing/ad-creatives',
      method: 'GET',
    },
    {
      name: 'store:marketing_anuncios:generate',
      description: 'Generar imagen de anuncio con IA',
      path: '/api/store/marketing/ad-creatives/:id/generate-stream',
      method: 'GET',
    },
    {
      name: 'store:marketing_anuncios:update',
      description: 'Actualizar detalles de anuncio',
      path: '/api/store/marketing/ad-creatives/:id',
      method: 'PATCH',
    },
    {
      name: 'store:marketing_anuncios:delete',
      description: 'Eliminar anuncio',
      path: '/api/store/marketing/ad-creatives/:id',
      method: 'DELETE',
    },

    // Social Sales Hub
    {
      name: 'store:social_sales:read',
      description: 'Leer estado de Social Sales',
      path: '/api/store/social-sales',
      method: 'GET',
    },
    {
      name: 'store:social_sales:manage',
      description: 'Administrar conexiones de Social Sales',
      path: '/api/store/social-sales',
      method: 'POST',
    },

    // Bandeja CRM (PLAN-CRM §4.3). Quien tiene `assign` ve todas las
    // conversaciones de la tienda; sin él, solo las asignadas a uno mismo.
    {
      name: 'store:crm_inbox:read',
      description: 'Ver la bandeja de conversaciones (solo las asignadas sin crm_inbox:assign)',
      path: '/api/store/customers/crm/conversations',
      method: 'GET',
    },
    {
      name: 'store:crm_inbox:manage',
      description: 'Responder, dejar notas internas, cerrar y reabrir conversaciones',
      path: '/api/store/customers/crm/conversations/*',
      method: 'POST',
    },
    {
      name: 'store:crm_inbox:assign',
      description: 'Asignar conversaciones y ver todas las de la tienda',
      path: '/api/store/customers/crm/conversations/*/assign',
      method: 'PATCH',
    },

    // CRM 360, tareas y pipeline (PLAN-CRM §4.5-§4.6). En tareas,
    // `store:crm_tasks:read_all` (o compatibilidad `crm_inbox:assign`) permite
    // ver todas las tareas del equipo; sin él cada quien ve solo las suyas.
    {
      name: 'store:crm_tasks:manage',
      description: 'Crear, asignarse y completar tareas del CRM',
      path: '/api/store/customers/crm/tasks',
      method: 'POST',
    },
    {
      name: 'store:crm_tasks:read_all',
      description: 'Ver todas las tareas del equipo',
      path: '/api/store/customers/crm/tasks',
      method: 'GET',
    },
    {
      name: 'store:crm_pipeline:read',
      description: 'Ver el pipeline de oportunidades',
      path: '/api/store/customers/crm/opportunities',
      method: 'GET',
    },
    {
      name: 'store:crm_pipeline:manage',
      description: 'Crear, mover, ganar y perder oportunidades',
      path: '/api/store/customers/crm/opportunities/*',
      method: 'POST',
    },
    {
      name: 'store:crm_segments:manage',
      description: 'Crear, renombrar y borrar etiquetas y segmentos del CRM',
      path: '/api/store/customers/crm/tags',
      method: 'POST',
    },
    // Tarjeta de fidelidad (QUI-1492)
    {
      name: 'store:loyalty:read',
      description: 'Ver la tarjeta de fidelidad, sus clientes y sus sellos',
      path: '/api/store/loyalty/program',
      method: 'GET',
    },
    {
      name: 'store:loyalty:enroll',
      description: 'Entregar la tarjeta de fidelidad a un cliente',
      path: '/api/store/loyalty/cards',
      method: 'POST',
    },
    {
      name: 'store:loyalty:redeem',
      description: 'Usar premios de fidelidad y confirmar tarjetas',
      path: '/api/store/loyalty/rewards/:id/prepare',
      method: 'POST',
    },
    {
      name: 'store:loyalty:adjust',
      description: 'Corregir sellos y bloquear tarjetas de fidelidad',
      path: '/api/store/loyalty/cards/:id/adjust',
      method: 'POST',
    },
    {
      name: 'store:loyalty:manage',
      description: 'Configurar la tarjeta de fidelidad y sus premios',
      path: '/api/store/loyalty/programs',
      method: 'POST',
    },
    // Campañas (PLAN-CRM §4.7): gastan dinero y escriben a clientes; aparte
    // de los segmentos para poder dar uno sin el otro.
    {
      name: 'store:crm_campaigns:send',
      description: 'Crear, estimar, enviar y cancelar campañas masivas del CRM',
      path: '/api/store/customers/crm/campaigns',
      method: 'POST',
    },
    // Sin él, teléfono y correo salen enmascarados en segmentos y campañas.
    {
      name: 'store:customers:contact:read',
      description: 'Ver teléfono y correo completos de los clientes en el CRM',
      path: '/api/store/customers/crm/segments/*/customers',
      method: 'GET',
    },

    // Reseñas
    {
      name: 'store:reviews:read',
      description: 'Leer reseñas',
      path: '/api/store/reviews',
      method: 'GET',
    },
    {
      name: 'store:reviews:read:stats',
      description: 'Ver estadísticas de reseñas',
      path: '/api/store/reviews/stats',
      method: 'GET',
    },
    {
      name: 'store:reviews:read:one',
      description: 'Leer reseña específica',
      path: '/api/store/reviews/:id',
      method: 'GET',
    },
    {
      name: 'store:reviews:moderate',
      description: 'Moderar reseñas (aprobar/rechazar/ocultar)',
      path: '/api/store/reviews/:id/approve',
      method: 'PATCH',
    },
    {
      name: 'store:reviews:delete',
      description: 'Eliminar reseña',
      path: '/api/store/reviews/:id',
      method: 'DELETE',
    },
    {
      name: 'store:reviews:respond',
      description: 'Responder a reseñas',
      path: '/api/store/reviews/:id/response',
      method: 'POST',
    },

    // Marcas
    {
      name: 'store:brands:create',
      description: 'Crear marca',
      path: '/api/store/brands',
      method: 'POST',
    },
    {
      name: 'store:brands:read',
      description: 'Leer marcas',
      path: '/api/store/brands',
      method: 'GET',
    },
    {
      name: 'store:brands:read:store',
      description: 'Leer marcas de tienda',
      path: '/api/store/brands/store/:storeId',
      method: 'GET',
    },
    {
      name: 'store:brands:read:one',
      description: 'Leer marca específica',
      path: '/api/store/brands/:id',
      method: 'GET',
    },
    {
      name: 'store:brands:read:slug',
      description: 'Leer marca por slug',
      path: '/api/store/brands/slug/:slug/store/:storeId',
      method: 'GET',
    },
    {
      name: 'store:brands:update',
      description: 'Actualizar marca',
      path: '/api/store/brands/:id',
      method: 'PATCH',
    },
    {
      name: 'store:brands:activate',
      description: 'Activar marca',
      path: '/api/store/brands/:id/activate',
      method: 'PATCH',
    },
    {
      name: 'store:brands:deactivate',
      description: 'Desactivar marca',
      path: '/api/store/brands/:id/deactivate',
      method: 'PATCH',
    },
    {
      name: 'store:brands:admin_delete',
      description: 'Eliminar marca (admin)',
      path: '/api/store/brands/:id',
      method: 'DELETE',
    },

    // Direcciones (Tienda)
    {
      name: 'store:addresses:create',
      description: 'Crear dirección de tienda',
      path: '/api/store/addresses/unique-create',
      method: 'POST',
    },
    {
      name: 'store:addresses:read',
      description: 'Leer direcciones de tienda',
      path: '/api/store/addresses/unique-read',
      method: 'GET',
    },
    {
      name: 'store:addresses:update',
      description: 'Actualizar dirección de tienda',
      path: '/api/store/addresses/:id/:id',
      method: 'PATCH',
    },
    {
      name: 'store:addresses:delete',
      description: 'Eliminar dirección de tienda',
      path: '/api/store/addresses/:id/:id',
      method: 'DELETE',
    },

    // Store Settings
    {
      name: 'store:settings:read',
      description: 'Leer configuración de tienda',
      path: '/api/store/settings',
      method: 'GET',
    },
    // QUI-1004 — historial de cargas masivas (solo lectura). Consultar si un
    // archivo está repetido y registrar una carga usan el permiso de la carga.
    {
      name: 'store:bulk_uploads:read',
      description: 'Ver historial de cargas masivas de la tienda',
      path: '/api/store/bulk-uploads',
      method: 'GET',
    },
    // Importador universal (odd/tasks/importador-universal.md §7, T0.2). Los
    // nombres viven en `IMPORT_PERMISSIONS`. Owner recibe los seis; admin, todos
    // menos `archive:delete`; manager, use, read y revert (sus filtros excluyen
    // el resto). Los roles operativos, ninguno: PENDING_DECISION. Cada carga
    // exige además el permiso de escritura del módulo destino (handler).
    // Mismas filas y pares en 20270425090000_imports_permissions y, el de
    // `archive:export` (u6-04), en 20270707080300_imports_archive_export_permission;
    // los compara `src/domains/auth/imports-permissions.spec.ts`.
    {
      name: IMPORT_PERMISSIONS.use,
      description: 'Abrir el importador, subir y analizar archivos',
      path: '/api/store/imports',
      method: 'POST',
    },
    {
      name: IMPORT_PERMISSIONS.read,
      description: 'Ver el historial y el detalle de las importaciones',
      path: '/api/store/imports',
      method: 'GET',
    },
    {
      name: IMPORT_PERMISSIONS.revert,
      description: 'Deshacer una importación',
      path: '/api/store/imports/:id/revert',
      method: 'POST',
    },
    {
      name: IMPORT_PERMISSIONS.archive_read,
      description: 'Descargar el archivo original de una importación',
      path: '/api/store/imports/:public_id/sources/:source_id/original',
      method: 'GET',
    },
    {
      name: IMPORT_PERMISSIONS.archive_delete,
      description: 'Eliminar el archivo original de una importación',
      path: '/api/store/imports/:public_id/sources/:source_id/original',
      method: 'DELETE',
    },
    // Papelera de reciclaje (QUI-1530): borra para siempre; solo dueño y admin.
    // Mismas filas y pares en 20270706090000_trash_permissions; los compara
    // `src/domains/auth/trash-permissions.spec.ts`.
    {
      name: 'store:trash:read',
      description: 'Ver la papelera de reciclaje',
      path: '/api/store/trash',
      method: 'GET',
    },
    {
      name: 'store:trash:delete',
      description: 'Eliminar definitivamente y vaciar la papelera de reciclaje',
      path: '/api/store/trash/:type/:id',
      method: 'DELETE',
    },
    {
      name: IMPORT_PERMISSIONS.archive_export,
      description: 'Descargar en Excel los datos guardados del sistema anterior',
      path: '/api/store/imports/archive/:archive_id/export',
      method: 'POST',
    },
    {
      name: 'store:settings:update',
      description: 'Actualizar configuración de tienda',
      path: '/api/store/settings',
      method: 'PATCH',
    },
    {
      name: 'store:settings:reset',
      description: 'Restablecer configuración de tienda',
      path: '/api/store/settings/reset',
      method: 'POST',
    },
    {
      name: 'store:settings:templates:read',
      description: 'Leer plantillas de configuración',
      path: '/api/store/settings/templates',
      method: 'GET',
    },
    {
      name: 'store:settings:templates:apply',
      description: 'Aplicar plantilla de configuración',
      path: '/api/store/settings/apply-template',
      method: 'POST',
    },
    {
      name: 'store:settings:fiscal_status:read',
      description: 'Leer estado fiscal de tienda',
      path: '/api/store/settings/fiscal-status',
      method: 'GET',
    },
    {
      name: 'store:settings:fiscal_status:write',
      description: 'Gestionar estado fiscal de tienda',
      path: '/api/store/settings/fiscal-status',
      method: 'POST',
    },
    {
      name: 'store:settings:fiscal_data:read',
      description:
        'Leer datos legales/fiscales (NIT, régimen, dirección) de tienda',
      path: '/api/store/settings/fiscal-data',
      method: 'GET',
    },
    {
      name: 'store:settings:fiscal_data:write',
      description:
        'Actualizar datos legales/fiscales (NIT, régimen, dirección) de tienda',
      path: '/api/store/settings/fiscal-data',
      method: 'PATCH',
    },

    // Metadata y Recolección de Datos
    {
      name: 'store:settings:write',
      description:
        'Escribir configuración de tienda (metadata, templates, email)',
      path: '/api/store/settings',
      method: 'POST',
    },
    // T37.6: Configuración → Métodos de pago (ver la pantalla y cambiarla).
    {
      name: 'store:payment_methods:manage',
      description: 'Ver y configurar los métodos de pago de la tienda',
      path: '/api/store/payment-methods/enable/:systemMethodId',
      method: 'POST',
    },
    {
      name: 'store:metadata:read',
      description: 'Leer campos de metadata',
      path: '/api/store/metadata-fields',
      method: 'GET',
    },
    {
      name: 'store:metadata:write',
      description: 'Gestionar campos de metadata',
      path: '/api/store/metadata-fields',
      method: 'POST',
    },
    {
      name: 'store:data_collection:templates:read',
      description: 'Leer plantillas de recolección de datos',
      path: '/api/store/data-collection/templates',
      method: 'GET',
    },
    {
      name: 'store:data_collection:templates:write',
      description: 'Gestionar plantillas de recolección de datos',
      path: '/api/store/data-collection/templates',
      method: 'POST',
    },
    {
      name: 'store:data_collection:submissions:read',
      description: 'Leer formularios enviados de recolección de datos',
      path: '/api/store/data-collection/submissions',
      method: 'GET',
    },
    {
      name: 'store:data_collection:submissions:write',
      description: 'Gestionar formularios de recolección de datos',
      path: '/api/store/data-collection/submissions',
      method: 'POST',
    },
    {
      name: 'store:customers:history:read',
      description: 'Leer historial de consultas del cliente',
      path: '/api/store/customers/:customerId/history',
      method: 'GET',
    },
    {
      name: 'store:customers:history:write',
      description: 'Agregar notas al historial del cliente',
      path: '/api/store/customers/:customerId/history/:bookingId/notes',
      method: 'POST',
    },
    {
      name: 'store:email_templates:read',
      description: 'Leer plantillas de email',
      path: '/api/store/email-templates',
      method: 'GET',
    },
    {
      name: 'store:email_templates:write',
      description: 'Gestionar plantillas de email',
      path: '/api/store/email-templates/:eventType',
      method: 'PUT',
    },
    // QUI-1199 D3: Configuración → Plantillas (impresión, correo y WhatsApp).
    // La migración 20270305090100_templates_unified los otorga a todo rol que
    // ya tenía los permisos viejos de los TRES canales (D90); el seed agrega, al
    // final y solo de forma aditiva, lo que `templatesPermissionsImpliedBy` deriva.
    {
      name: 'store:templates:read',
      description: 'Ver plantillas de impresión, correo y WhatsApp',
      path: '/api/store/templates',
      method: 'GET',
    },
    {
      name: 'store:templates:manage',
      description: 'Gestionar plantillas de impresión, correo y WhatsApp',
      path: '/api/store/templates',
      method: 'POST',
    },
    {
      name: 'store:reservations:write',
      description: 'Escribir reservas (check-in, submissions)',
      path: '/api/store/reservations/:id/check-in',
      method: 'PATCH',
    },

    // Store Domains
    {
      name: 'store:domains:create',
      description: 'Crear dominio de tienda',
      path: '/api/store/domains',
      method: 'POST',
    },
    {
      name: 'store:domains:read',
      description: 'Leer dominios de tienda',
      path: '/api/store/domains',
      method: 'GET',
    },
    {
      name: 'store:domains:update',
      description: 'Actualizar dominio de tienda',
      path: '/api/store/domains/:id',
      method: 'PATCH',
    },
    {
      name: 'store:domains:delete',
      description: 'Eliminar dominio de tienda',
      path: '/api/store/domains/:id',
      method: 'DELETE',
    },

    // Store Ecommerce
    {
      name: 'store:ecommerce:read',
      description: 'Leer configuración de ecommerce',
      path: '/api/store/ecommerce/settings',
      method: 'GET',
    },
    {
      name: 'store:ecommerce:update',
      description: 'Actualizar configuración de ecommerce',
      path: '/api/store/ecommerce/settings',
      method: 'PATCH',
    },

    // Direcciones
    {
      name: 'organization:addresses:create',
      description: 'Crear dirección',
      path: '/api/organization/addresses',
      method: 'POST',
    },
    {
      name: 'organization:addresses:read',
      description: 'Leer direcciones',
      path: '/api/organization/addresses',
      method: 'GET',
    },
    {
      name: 'organization:addresses:update',
      description: 'Actualizar dirección',
      path: '/api/organization/addresses/:id',
      method: 'PATCH',
    },
    {
      name: 'organization:addresses:delete',
      description: 'Eliminar dirección',
      path: '/api/organization/addresses/:id',
      method: 'DELETE',
    },

    // Roles
    {
      name: 'organization:roles:permissions:read',
      description: 'Leer permisos de rol',
      path: '/api/organization/roles/:id/permissions',
      method: 'GET',
    },

    // Dominios (Super Admin)
    {
      name: 'domains.create',
      description: 'Crear configuración de dominio',
      path: '/api/superadmin/domains',
      method: 'POST',
    },
    {
      name: 'domains.read',
      description: 'Leer configuraciones de dominio',
      path: '/api/superadmin/domains',
      method: 'GET',
    },
    {
      name: 'domains.read.hostname',
      description: 'Leer configuración por hostname',
      path: '/api/superadmin/domains/hostname/:hostname',
      method: 'GET',
    },
    {
      name: 'domains.read.one',
      description: 'Leer configuración por ID',
      path: '/api/superadmin/domains/:id',
      method: 'GET',
    },
    {
      name: 'domains.update',
      description: 'Actualizar configuración de dominio',
      path: '/api/superadmin/domains/hostname/:hostname',
      method: 'PUT',
    },
    {
      name: 'domains.delete',
      description: 'Eliminar configuración de dominio',
      path: '/api/superadmin/domains/hostname/:hostname',
      method: 'DELETE',
    },
    {
      name: 'domains.duplicate',
      description: 'Duplicar configuración de dominio',
      path: '/api/superadmin/domains/hostname/:hostname/duplicate',
      method: 'POST',
    },
    {
      name: 'domains.read.organization',
      description: 'Leer configuraciones por organización',
      path: '/api/superadmin/domains/organization/:organizationId',
      method: 'GET',
    },
    {
      name: 'domains.read.store',
      description: 'Leer configuraciones por tienda',
      path: '/api/superadmin/domains/store/:storeId',
      method: 'GET',
    },
    {
      name: 'domains.validate',
      description: 'Validar hostname',
      path: '/api/superadmin/domains/validate-hostname',
      method: 'POST',
    },
    {
      name: 'domains.verify',
      description: 'Verificar configuración DNS',
      path: '/api/superadmin/domains/hostname/:hostname/verify',
      method: 'POST',
    },
    {
      name: 'domains.resolve',
      description: 'Resolver configuración de dominio (público)',
      path: '/api/public/domains/resolve/:hostname',
      method: 'GET',
    },
    {
      name: 'domains.check',
      description: 'Verificar disponibilidad de hostname (público)',
      path: '/api/public/domains/check/:hostname',
      method: 'GET',
    },

    // Impuestos
    {
      name: 'store:taxes:create',
      description: 'Crear categoría de impuesto',
      path: '/api/taxes',
      method: 'POST',
    },
    {
      name: 'store:taxes:read',
      description: 'Leer categorías de impuestos',
      path: '/api/taxes',
      method: 'GET',
    },
    {
      name: 'store:taxes:read:one',
      description: 'Leer categoría de impuesto específica',
      path: '/api/taxes/:id',
      method: 'GET',
    },
    {
      name: 'store:taxes:update',
      description: 'Actualizar categoría de impuesto',
      path: '/api/taxes/:id',
      method: 'PATCH',
    },
    {
      name: 'store:taxes:delete',
      description: 'Eliminar categoría de impuesto',
      path: '/api/taxes/:id',
      method: 'DELETE',
    },

    // Auditoría
    {
      name: 'audit.logs',
      description: 'Leer logs de auditoría',
      path: '/api/audit/logs',
      method: 'GET',
    },
    {
      name: 'audit.stats',
      description: 'Leer estadísticas de auditoría',
      path: '/api/audit/stats',
      method: 'GET',
    },

    // Logs de seguridad
    {
      name: 'security.logs.failed',
      description: 'Leer logs de login fallidos',
      path: '/api/security-logs/failed-logins',
      method: 'GET',
    },
    {
      name: 'security.logs.locks',
      description: 'Leer logs de bloqueo de cuentas',
      path: '/api/security-logs/account-locks',
      method: 'GET',
    },
    {
      name: 'security.logs.password',
      description: 'Leer logs de cambios de contraseña',
      path: '/api/security-logs/password-changes',
      method: 'GET',
    },
    {
      name: 'security.logs.suspicious',
      description: 'Leer logs de actividad sospechosa',
      path: '/api/security-logs/suspicious-activity',
      method: 'GET',
    },
    {
      name: 'security.summary',
      description: 'Leer resumen de seguridad',
      path: '/api/security-logs/security-summary',
      method: 'GET',
    },

    // Rate Limiting
    {
      name: 'rate.limiting.status',
      description: 'Ver estado de rate limiting',
      path: '/api/rate-limiting/status',
      method: 'GET',
    },
    {
      name: 'rate.limiting.attempts',
      description: 'Ver intentos de rate limiting',
      path: '/api/rate-limiting/attempts',
      method: 'GET',
    },
    {
      name: 'rate.limiting.reset',
      description: 'Resetear contador de rate limiting',
      path: '/api/rate-limiting/reset',
      method: 'POST',
    },
    {
      name: 'rate.limiting.config',
      description: 'Actualizar configuración de rate limiting',
      path: '/api/rate-limiting/config',
      method: 'PUT',
    },
    {
      name: 'rate.limiting.unblock',
      description: 'Desbloquear IP',
      path: '/api/rate-limiting/blocked',
      method: 'DELETE',
    },

    // Email
    {
      name: 'email.config',
      description: 'Ver configuración de email',
      path: '/api/email/config',
      method: 'GET',
    },
    {
      name: 'email.test',
      description: 'Probar servicio de email',
      path: '/api/email/test',
      method: 'POST',
    },
    {
      name: 'email.test.template',
      description: 'Probar template de email',
      path: '/api/email/test-template',
      method: 'POST',
    },
    {
      name: 'email.switch.provider',
      description: 'Cambiar proveedor de email',
      path: '/api/email/switch-provider',
      method: 'POST',
    },

    // Sistema
    {
      name: 'system.health',
      description: 'Ver salud del sistema',
      // Coincidencia EXACTA: antes era `/api` con `method: GET`, que el
      // guard interpretaba como `startsWith('/api')` y abría cualquier GET
      // del `/api/*` a quien tuviera este permiso — fuga real, porque
      // `system.health` se asigna a 8 roles incluido `customer`.
      path: '/api/health',
      method: 'GET',
    },
    {
      name: 'system.test',
      description: 'Endpoints de prueba',
      path: '/api/test',
      method: 'GET',
    },
    // Login Attempts
    {
      name: 'organization:login_attempts:read',
      description: 'Leer intentos de login',
      path: '/organization/login-attempts',
      method: 'GET',
    },
    // Payment Policies
    {
      name: 'organization:payment_policies:read',
      description: 'Leer políticas de pago',
      path: '/organization/payment-policies',
      method: 'GET',
    },
    {
      name: 'organization:payment_policies:update',
      description: 'Actualizar políticas de pago',
      path: '/organization/payment-policies',
      method: 'PUT',
    },
    // User Sessions
    {
      name: 'organization:user_sessions:read',
      description: 'Leer sesiones de usuario',
      path: '/organization/sessions',
      method: 'GET',
    },
    {
      name: 'organization:user_sessions:delete',
      description: 'Eliminar sesiones de usuario',
      path: '/organization/sessions',
      method: 'DELETE',
    },
    // Inventario
    {
      name: 'store:inventory:adjustments:create',
      description: 'Crear ajuste de inventario',
      path: '/api/inventory/adjustments',
      method: 'POST',
    },
    {
      name: 'store:inventory:adjustments:read',
      description: 'Leer ajustes de inventario',
      path: '/api/inventory/adjustments',
      method: 'GET',
    },
    {
      name: 'store:inventory:adjustments:approve',
      description: 'Aprobar ajuste de inventario',
      path: '/api/inventory/adjustments/:id/approve',
      method: 'PATCH',
    },
    {
      name: 'store:inventory:adjustments:delete',
      description: 'Eliminar ajuste de inventario',
      path: '/api/inventory/adjustments/:id',
      method: 'DELETE',
    },
    {
      name: 'store:inventory:transactions:create',
      description: 'Crear transacción de inventario',
      path: '/api/inventory/transactions',
      method: 'POST',
    },
    {
      name: 'store:inventory:transactions:read',
      description: 'Leer transacciones de inventario',
      path: '/api/inventory/transactions',
      method: 'GET',
    },
    // Stock Transfers
    {
      name: 'store:stock-transfers:create',
      description: 'Crear transferencia de inventario',
      path: '/api/store/stock-transfers',
      method: 'POST',
    },
    {
      name: 'store:stock-transfers:cross-store',
      description:
        'Policy: crear/aprobar transferencias cross-store entre bodegas de distintas tiendas (solo modo organizational). Se evalúa dentro del mismo endpoint POST /api/store/stock-transfers.',
      path: '/policy/stock-transfers/cross-store',
      method: 'POST',
    },
    {
      name: 'store:stock-transfers:read',
      description: 'Leer transferencias de inventario',
      path: '/api/store/stock-transfers',
      method: 'GET',
    },
    {
      name: 'store:stock-transfers:update',
      description: 'Actualizar transferencia de inventario',
      path: '/api/store/stock-transfers/:id',
      method: 'PATCH',
    },
    // D2 — aprobar es una acción propia: cualquier usuario con este permiso
    // puede aprobar (incluido el creador). El endpoint acepta además el
    // histórico `update` para no quitarle la acción a los roles existentes.
    {
      name: 'store:stock-transfers:approve',
      description:
        'Aprobar una transferencia de inventario (no mueve stock; reserva el origen)',
      path: '/api/store/stock-transfers/:id/approve',
      method: 'PATCH',
    },
    {
      name: 'store:stock-transfers:delete',
      description: 'Eliminar transferencia de inventario',
      path: '/api/store/stock-transfers/:id',
      method: 'DELETE',
    },
    // Suppliers: el namespace canónico es `store:inventory:suppliers:*`
    // (definido más abajo), que es el que exige
    // `store/inventory/suppliers/suppliers.controller.ts`. El namespace
    // `store:suppliers:*` era del módulo duplicado ya eliminado.
    // Store Addresses
    {
      name: 'store:addresses:create',
      description: 'Crear dirección de tienda',
      path: '/api/store/addresses',
      method: 'POST',
    },
    {
      name: 'store:addresses:read',
      description: 'Leer direcciones de tienda',
      path: '/api/store/addresses',
      method: 'GET',
    },
    {
      name: 'store:addresses:update',
      description: 'Actualizar dirección de tienda',
      path: '/api/store/addresses/:id',
      method: 'PATCH',
    },
    {
      name: 'store:addresses:delete',
      description: 'Eliminar dirección de tienda',
      path: '/api/store/addresses/:id',
      method: 'DELETE',
    },
    // Store Management
    {
      name: 'store:stores:create',
      description: 'Crear tienda (Store Level)',
      path: '/api/store/stores',
      method: 'POST',
    },
    {
      name: 'store:stores:read',
      description: 'Leer tienda (Store Level)',
      path: '/api/store/stores',
      method: 'GET',
    },
    {
      name: 'store:stores:update',
      description: 'Actualizar tienda (Store Level)',
      path: '/api/store/stores/:id',
      method: 'PATCH',
    },
    {
      name: 'store:stores:delete',
      description: 'Eliminar tienda (Store Level)',
      path: '/api/store/stores/:id',
      method: 'DELETE',
    },
    // Organization Settings
    {
      name: 'organization:settings:read',
      description: 'Leer configuración de organización',
      path: '/organization/settings',
      method: 'GET',
    },
    {
      name: 'organization:settings:update',
      description: 'Actualizar configuración de organización',
      path: '/organization/settings',
      method: 'PUT',
    },
    {
      name: 'organization:inventory:set-mode',
      description:
        'Cambiar el modo de inventario de la organización (organizational/independent)',
      path: '/organization/settings/inventory/mode',
      method: 'PATCH',
    },
    // Sección `inventory` de organization_settings (Plan Unificado P3.2)
    // — `costing_method` con precedencia ORG > STORE > default. LIFO rechazado a
    // nivel DTO. ORG_ADMIN/owner heredan ambos por el filtro `organization:*`.
    {
      name: 'organization:settings:inventory:read',
      description:
        'Leer la sección inventory de organization_settings (costing_method, mode, alerts)',
      path: '/organization/settings/inventory',
      method: 'GET',
    },
    {
      name: 'organization:settings:inventory:write',
      description:
        'Actualizar la sección inventory de organization_settings (sólo costing_method por ahora; LIFO rechazado)',
      path: '/organization/settings/inventory',
      method: 'PUT',
    },
    // Inventario org-native (Plan P2 — write parity)
    // Locaciones de inventario a nivel organización (incluye central warehouses).
    {
      name: 'organization:inventory:locations:create',
      description: 'Crear ubicaciones de inventario a nivel organización',
      path: '/api/organization/inventory/locations',
      method: 'POST',
    },
    {
      name: 'organization:inventory:locations:update',
      description: 'Actualizar ubicaciones de inventario a nivel organización',
      path: '/api/organization/inventory/locations/:id',
      method: 'PATCH',
    },
    {
      name: 'organization:inventory:locations:delete',
      description: 'Eliminar ubicaciones de inventario a nivel organización',
      path: '/api/organization/inventory/locations/:id',
      method: 'DELETE',
    },
    // Proveedores a nivel organización (CRUD canónico — store mantiene sólo lectura).
    {
      name: 'organization:inventory:suppliers:create',
      description: 'Crear proveedores a nivel organización',
      path: '/api/organization/inventory/suppliers',
      method: 'POST',
    },
    {
      name: 'organization:inventory:suppliers:update',
      description: 'Actualizar proveedores a nivel organización',
      path: '/api/organization/inventory/suppliers/:id',
      method: 'PATCH',
    },
    {
      name: 'organization:inventory:suppliers:delete',
      description: 'Soft-delete de proveedores a nivel organización',
      path: '/api/organization/inventory/suppliers/:id',
      method: 'DELETE',
    },
    // Ajustes de inventario a nivel organización (delegan a la lógica de store).
    {
      name: 'organization:inventory:adjustments:read',
      description: 'Leer ajustes de inventario a nivel organización',
      path: '/api/organization/inventory/adjustments',
      method: 'GET',
    },
    {
      name: 'organization:inventory:adjustments:create',
      description: 'Crear ajustes de inventario a nivel organización',
      path: '/api/organization/inventory/adjustments',
      method: 'POST',
    },
    {
      name: 'organization:inventory:adjustments:approve',
      description: 'Aprobar ajustes de inventario a nivel organización',
      path: '/api/organization/inventory/adjustments/:id/approve',
      method: 'PATCH',
    },
    {
      name: 'organization:inventory:adjustments:delete',
      description: 'Cancelar/eliminar ajustes de inventario pendientes',
      path: '/api/organization/inventory/adjustments/:id',
      method: 'DELETE',
    },
    // Ledger de transacciones de inventario consolidado por organización.
    {
      name: 'organization:inventory:transactions:read',
      description:
        'Leer el ledger de transacciones de inventario a nivel organización',
      path: '/api/organization/inventory/transactions',
      method: 'GET',
    },
    // Listado consolidado de números de serie a nivel organización (read-only).
    {
      name: 'organization:inventory:serial-numbers:read',
      description:
        'Leer números de serie de inventario consolidados a nivel organización',
      path: '/api/organization/inventory/serial-numbers',
      method: 'GET',
    },
    // Transferencias de inventario org-native — ciclo completo (TWO-STEP §13#1).
    {
      name: 'organization:inventory:transfers:create',
      description:
        'Crear transferencias de inventario cross-store / cross-warehouse',
      path: '/api/organization/inventory/transfers',
      method: 'POST',
    },
    {
      name: 'organization:inventory:transfers:read',
      description: 'Leer transferencias de inventario a nivel organización',
      path: '/api/organization/inventory/transfers',
      method: 'GET',
    },
    {
      name: 'organization:inventory:transfers:approve',
      description:
        'Aprobar una transferencia (no mueve stock — sólo marca aprobada)',
      path: '/api/organization/inventory/transfers/:id/approve',
      method: 'PATCH',
    },
    {
      name: 'organization:inventory:transfers:dispatch',
      description:
        'Despachar una transferencia (decrementa stock de la ubicación origen)',
      path: '/api/organization/inventory/transfers/:id/dispatch',
      method: 'PATCH',
    },
    {
      name: 'organization:inventory:transfers:complete',
      description:
        'Completar una transferencia (incrementa stock de la ubicación destino)',
      path: '/api/organization/inventory/transfers/:id/complete',
      method: 'PATCH',
    },
    {
      name: 'organization:inventory:transfers:cancel',
      description:
        'Cancelar una transferencia en cualquier estado previo a completed',
      path: '/api/organization/inventory/transfers/:id/cancel',
      method: 'PATCH',
    },
    // Lotes de inventario consolidados a nivel organización (read-only, foco en caducidad).
    {
      name: 'organization:inventory:batches:read',
      description: 'Leer lotes de inventario a nivel organización',
      path: '/api/organization/inventory/batches',
      method: 'GET',
    },
    // Operating Scope wizard (Phase 4)
    {
      name: 'organization:settings:operating_scope:read',
      description:
        'Leer el operating_scope vigente, partner flag y audit log reciente',
      path: '/organization/settings/operating-scope',
      method: 'GET',
    },
    {
      name: 'organization:settings:operating_scope:write',
      description:
        'Migrar operating_scope (STORE ↔ ORGANIZATION) vía wizard con audit log',
      path: '/organization/settings/operating-scope/apply',
      method: 'POST',
    },
    {
      name: 'organization:settings:fiscal_scope:read',
      description:
        'Leer el fiscal_scope vigente, operating_scope y audit log reciente',
      path: '/organization/settings/fiscal-scope',
      method: 'GET',
    },
    {
      name: 'organization:settings:fiscal_scope:write',
      description:
        'Migrar fiscal_scope (STORE ↔ ORGANIZATION) vía wizard con audit log',
      path: '/organization/settings/fiscal-scope/apply',
      method: 'POST',
    },
    {
      name: 'organization:settings:fiscal_status:read',
      description: 'Leer estado fiscal de organización',
      path: '/organization/settings/fiscal-status',
      method: 'GET',
    },
    {
      name: 'organization:settings:fiscal_status:write',
      description: 'Gestionar estado fiscal de organización',
      path: '/organization/settings/fiscal-status',
      method: 'POST',
    },
    {
      name: 'organization:settings:fiscal_data:read',
      description:
        'Leer datos legales/fiscales (NIT, régimen, dirección) de organización',
      path: '/organization/settings/fiscal-data',
      method: 'GET',
    },
    {
      name: 'organization:settings:fiscal_data:write',
      description:
        'Actualizar datos legales/fiscales (NIT, régimen, dirección) de organización',
      path: '/organization/settings/fiscal-data',
      method: 'PATCH',
    },

    // Notificaciones (Tienda)
    {
      name: 'store:notifications:read',
      description: 'Leer notificaciones de tienda',
      path: '/api/store/notifications',
      method: 'GET',
    },
    {
      name: 'store:notifications:update',
      description: 'Actualizar notificaciones (marcar leídas, suscripciones)',
      path: '/api/store/notifications',
      method: 'PATCH',
    },

    // POS Access
    {
      name: 'store:pos:access',
      description: 'Acceder al estado de validación de horario POS',
      path: '/api/store/settings/schedule-status',
      method: 'GET',
    },
    {
      name: 'store:pos:price_override',
      description: 'Editar el precio final de productos permitidos en POS',
      path: '/api/store/payments/pos/price-override',
      method: 'POST',
    },
    {
      // Hotfix pos-direccion-cliente (12-dic-2026): poner a mano el precio del
      // envío (cobro POS, editor de órdenes, manual-quote). Owner, admin, manager
      // y supervisor por defecto; el cajero NO. Migración 20270314090000.
      name: 'store:pos:shipping_price_override',
      description: 'Cambiar a mano el precio del envío en el POS y en el editor de órdenes',
      path: '/api/store/shipping/manual-quote',
      method: 'POST',
    },
    {
      name: 'store:pos:custom_items:create',
      description: 'Crear ítems personalizados facturables desde POS',
      path: '/api/store/payments/pos/custom-items',
      method: 'POST',
    },

    // Facturación (Invoicing)
    {
      name: 'invoicing:read',
      description: 'Leer facturación',
      path: '/api/store/invoicing',
      method: 'GET',
    },
    {
      name: 'invoicing:write',
      description: 'Crear/Actualizar facturación',
      path: '/api/store/invoicing',
      method: 'POST',
    },
    {
      name: 'invoicing:delete',
      description: 'Eliminar facturación',
      path: '/api/store/invoicing/:id',
      method: 'DELETE',
    },

    // Documentos recibidos tiene pares ruta/verbo propios; no reutilizar los
    // permisos de facturas emitidas ni una ruta centinela compartida.
    {
      name: 'invoicing:received:read',
      description: 'Leer documentos de proveedores recibidos por la tienda',
      path: '/api/store/invoicing/received-documents',
      method: 'GET',
    },
    {
      name: 'invoicing:received:import',
      description: 'Capturar manualmente o importar XML de documentos recibidos',
      path: '/api/store/invoicing/received-documents/manual',
      method: 'POST',
    },
    {
      name: 'invoicing:received:review',
      description: 'Revisar datos fiscales de documentos recibidos por la tienda',
      path: '/api/store/invoicing/received-documents/:id/review',
      method: 'PATCH',
    },
    {
      name: 'invoicing:received:events:configure',
      description: 'Solicitar la habilitación de eventos DIAN de comprador para la tienda',
      path: '/api/store/invoicing/received-documents/buyer-event-enablement/request',
      method: 'POST',
    },
    {
      name: 'invoicing:received:events:emit',
      description: 'Emitir eventos DIAN de comprador para documentos recibidos por la tienda',
      path: '/api/store/invoicing/received-documents/:id/buyer-events',
      method: 'POST',
    },
    {
      name: 'invoicing:received:connections:configure',
      description: 'Configurar conexiones de recepción de documentos para la tienda',
      path: '/api/store/invoicing/received-documents/connections',
      method: 'GET',
    },
    {
      name: 'invoicing:received:connections:sync',
      description: 'Solicitar o reintentar sincronizaciones de recepción de documentos para la tienda',
      path: '/api/store/invoicing/received-documents/connections/:id/sync',
      method: 'POST',
    },
    {
      name: 'invoicing:received:match:confirm',
      description: 'Confirmar una asignación comercial entre una línea recibida y una orden, recepción o gasto de la tienda; no registra recepción física ni contabilización',
      path: '/api/store/invoicing/received-documents/:id/match-allocations',
      method: 'POST',
    },
    {
      name: 'invoicing:received:match:revoke',
      description: 'Revocar una asignación comercial de línea recibida de la tienda, conservando su historial; no revierte inventario ni contabilización',
      path: '/api/store/invoicing/received-documents/:id/match-allocations/:allocationId/revoke',
      method: 'POST',
    },

    // Perfiles de facturación (CP-INVOICE-PROFILES-AIU-DIAN)
    //
    // El `path` de una fila NO es documentación: es una CONCESIÓN. `PermissionsGuard`
    // autoriza por dos vías en disyunción, y la primera ignora por completo lo que el
    // handler declaró en `@Permissions(...)` — le basta que alguna fila del usuario
    // case `path === route.path && method === request.method`
    // (`domains/auth/guards/permissions.guard.ts:47-84`). O sea: quien porte una de
    // estas filas entra a ESA ruta exacta aunque el handler pida otro permiso.
    //
    // Y `permissions` lleva `@@unique([path, method])`, así que el par es EXCLUSIVO:
    // dos nombres no pueden compartirlo. El segundo insert levanta P2002 y el bucle
    // de arriba lo captura como «ya existe» — la fila simplemente no se crea, en
    // silencio, y `@Permissions('<ese nombre>')` acaba negando a todo el mundo porque
    // no hay fila que casar por nombre. De ahí que los 4 pares de abajo sean
    // deliberadamente distintos entre sí y distintos de las 3 filas `invoicing:*`
    // preexistentes (`/api/store/invoicing` GET/POST y `/api/store/invoicing/:id`
    // DELETE): la coincidencia es EXACTA desde que se arregló la fuga del prefijo, así
    // que `/api/store/invoicing` no franquea `/api/store/invoicing/profiles`.
    {
      name: 'invoicing:profiles:read',
      description:
        'Leer perfiles de facturación (listado, detalle, versiones, plantillas y catálogo)',
      path: '/api/store/invoicing/profiles',
      method: 'GET',
    },
    {
      name: 'invoicing:profiles:write',
      description:
        'Crear, editar, clonar, activar y desactivar perfiles de facturación',
      path: '/api/store/invoicing/profiles',
      method: 'POST',
    },
    {
      name: 'invoicing:profiles:delete',
      description: 'Eliminar un perfil de facturación sin facturas timbradas',
      path: '/api/store/invoicing/profiles/:id',
      method: 'DELETE',
    },
    // `set_default` va aparte de `write` a propósito, y no por gusto de granularidad:
    // marcar un perfil como predeterminado cambia con qué configuración fiscal se
    // calculan las facturas que se emitan DESPUÉS sin elegir perfil explícitamente.
    // Editar un perfil afecta a un perfil; cambiar el predeterminado redirige el
    // camino por omisión de toda la tienda. Son alcances distintos y merecen
    // decisiones de asignación distintas.
    //
    // Que sea «aparte» sólo es real si su par (path, method) es propio: si compartiera
    // el de `write`, el `@@unique` impediría crear la fila y la separación existiría
    // únicamente en el nombre. Por eso la ruta de la Fase C es
    // `POST …/profiles/:id/set-default` y no un campo dentro del PATCH del perfil.
    {
      name: 'invoicing:profiles:set_default',
      description:
        'Marcar un perfil de facturación como predeterminado de su tipo de operación',
      path: '/api/store/invoicing/profiles/:id/set-default',
      method: 'POST',
    },
    // Promociones
    {
      name: 'store:promotions:read',
      description: 'Leer promociones',
      path: '/api/store/promotions',
      method: 'GET',
    },
    {
      name: 'store:promotions:create',
      description: 'Crear promoción',
      path: '/api/store/promotions',
      method: 'POST',
    },
    {
      name: 'store:promotions:update',
      description: 'Actualizar promoción',
      path: '/api/store/promotions/:id',
      method: 'PATCH',
    },
    {
      name: 'store:promotions:delete',
      description: 'Eliminar promoción',
      path: '/api/store/promotions/:id',
      method: 'DELETE',
    },
    {
      name: 'store:promotions:manage',
      description:
        'Gestionar estado de promociones (activar, pausar, cancelar)',
      path: '/api/store/promotions/:id/activate',
      method: 'POST',
    },

    {
      name: 'store:accounting:account_mappings:create',
      description: 'Crear mapeo de cuentas contables',
      path: '/api/store/accounting/account-mappings',
      method: 'POST',
    },
    {
      name: 'store:accounting:account_mappings:read',
      description: 'Leer mapeo de cuentas contables',
      path: '/api/store/accounting/account-mappings',
      method: 'GET',
    },
    {
      name: 'store:accounting:account_mappings:update',
      description: 'Actualizar mapeo de cuentas contables',
      path: '/api/store/accounting/account-mappings',
      method: 'PATCH',
    },
    {
      name: 'store:accounting:chart_of_accounts:create',
      description: 'Crear plan de cuentas',
      path: '/api/store/accounting/chart-of-accounts',
      method: 'POST',
    },
    {
      name: 'store:accounting:chart_of_accounts:delete',
      description: 'Eliminar plan de cuentas',
      path: '/api/store/accounting/chart-of-accounts',
      method: 'DELETE',
    },
    {
      name: 'store:accounting:chart_of_accounts:read',
      description: 'Leer plan de cuentas',
      path: '/api/store/accounting/chart-of-accounts',
      method: 'GET',
    },
    {
      name: 'store:accounting:chart_of_accounts:update',
      description: 'Actualizar plan de cuentas',
      path: '/api/store/accounting/chart-of-accounts',
      method: 'PATCH',
    },
    {
      name: 'store:accounting:fiscal_periods:create',
      description: 'Crear períodos fiscales',
      path: '/api/store/accounting/fiscal-periods',
      method: 'POST',
    },
    {
      name: 'store:accounting:fiscal_periods:delete',
      description: 'Eliminar períodos fiscales',
      path: '/api/store/accounting/fiscal-periods',
      method: 'DELETE',
    },
    {
      name: 'store:accounting:fiscal_periods:read',
      description: 'Leer períodos fiscales',
      path: '/api/store/accounting/fiscal-periods',
      method: 'GET',
    },
    {
      name: 'store:accounting:fiscal_periods:update',
      description: 'Actualizar períodos fiscales',
      path: '/api/store/accounting/fiscal-periods',
      method: 'PATCH',
    },
    {
      name: 'store:accounting:journal_entries:create',
      description: 'Crear asientos contables',
      path: '/api/store/accounting/journal-entries',
      method: 'POST',
    },
    {
      name: 'store:accounting:journal_entries:delete',
      description: 'Eliminar asientos contables',
      path: '/api/store/accounting/journal-entries',
      method: 'DELETE',
    },
    {
      name: 'store:accounting:journal_entries:post',
      description: 'Publicar asientos contables',
      path: '/api/store/accounting/journal-entries',
      method: 'PATCH',
    },
    {
      name: 'store:accounting:journal_entries:read',
      description: 'Leer asientos contables',
      path: '/api/store/accounting/journal-entries',
      method: 'GET',
    },
    {
      name: 'store:accounting:journal_entries:update',
      description: 'Actualizar asientos contables',
      path: '/api/store/accounting/journal-entries/:id',
      method: 'PATCH',
    },
    {
      name: 'store:accounting:journal_entries:void',
      description: 'Anular asientos contables',
      path: '/api/store/accounting/journal-entries/:id/void',
      method: 'PATCH',
    },
    {
      name: 'store:accounting:reports:read',
      description: 'Leer reportes contables',
      path: '/api/store/accounting/reports',
      method: 'GET',
    },
    {
      name: 'store:analytics:read',
      description: 'Leer análisis',
      path: '/api/store/analytics',
      method: 'GET',
    },
    {
      name: 'store:weekly_report:read',
      description: 'Leer el reporte semanal (Tu Semana en Vendix)',
      path: '/api/store/weekly-report',
      method: 'GET',
    },
    {
      name: 'store:reports:read',
      description: 'Ver reportes generales',
      path: '/api/store/reports',
      method: 'GET',
    },
    // ---------------------------------------------------------------------
    // Nombres que los controladores exigían sin que existiera la fila.
    //
    // `@Permissions('store:payroll:read')` y los tres `reports:*:read`
    // decoran rutas reales, pero ninguno tenía fila en `permissions`. Un
    // nombre sin fila no lo puede tener NADIE: la vía por nombre del guard
    // compara contra `userPerm.name`, y si el nombre no existe en el
    // catálogo no hay usuario que lo porte. Esas rutas sólo quedaban
    // alcanzables por la vía de RUTA, que hasta ahora casaba por prefijo —
    // así que al pasar el guard a coincidencia exacta se quedaron sin
    // ninguna vía, incluso para `owner`, que recibe todos los permisos que
    // existen. Se veía como «owner perdió los reportes de nómina» y en
    // realidad el permiso nunca había sido creado.
    //
    // El `path` es informativo en estos cuatro: los controladores los
    // exigen por nombre, y una sola fila cubre las 3-4 rutas del grupo.
    {
      name: 'store:payroll:read',
      description: 'Ver reportes de nómina de la tienda',
      path: '/api/store/reports/payroll',
      method: 'GET',
    },
    {
      name: 'reports:sales:read',
      description: 'Ver reportes de ventas de la organización',
      path: '/api/organization/reports/sales',
      method: 'GET',
    },
    {
      name: 'reports:inventory:read',
      description: 'Ver reportes de inventario de la organización',
      path: '/api/organization/reports/inventory',
      method: 'GET',
    },
    {
      name: 'reports:financial:read',
      description: 'Ver reportes financieros de la organización',
      path: '/api/organization/reports/financial',
      method: 'GET',
    },
    {
      name: 'store:expenses:approve',
      description: 'Approve expenses',
      path: '/api/store/expenses',
      method: 'PATCH',
    },
    {
      name: 'store:expenses:cancel',
      description: 'Cancel expenses',
      path: '/api/store/expenses/:id/cancel',
      method: 'PATCH',
    },
    {
      name: 'store:expenses:create',
      description: 'Create expenses',
      path: '/api/store/expenses',
      method: 'POST',
    },
    {
      name: 'store:expenses:delete',
      description: 'Delete expenses',
      path: '/api/store/expenses',
      method: 'DELETE',
    },
    {
      name: 'store:expenses:pay',
      description: 'Pay expenses',
      path: '/api/store/expenses/:id/pay',
      method: 'PATCH',
    },
    {
      name: 'store:expenses:read',
      description: 'Read expenses',
      path: '/api/store/expenses',
      method: 'GET',
    },
    {
      name: 'store:expenses:reject',
      description: 'Reject expenses',
      path: '/api/store/expenses/:id/reject',
      method: 'PATCH',
    },
    {
      name: 'store:expenses:update',
      description: 'Update expenses',
      path: '/api/store/expenses/:id',
      method: 'PATCH',
    },
    {
      name: 'store:expenses:refund',
      description: 'Refund expenses',
      path: '/api/store/expenses/:id/refund',
      method: 'POST',
    },
    {
      name: 'store:inventory:inventory:create',
      description: 'Create inventory inventory',
      path: '/api/store/inventory/inventory',
      method: 'POST',
    },
    {
      name: 'store:inventory:inventory:read',
      description: 'Read inventory inventory',
      path: '/api/store/inventory/inventory',
      method: 'GET',
    },
    {
      name: 'store:inventory:locations:create',
      description: 'Create inventory locations',
      path: '/api/store/inventory/locations',
      method: 'POST',
    },
    {
      name: 'store:inventory:locations:delete',
      description: 'Delete inventory locations',
      path: '/api/store/inventory/locations',
      method: 'DELETE',
    },
    {
      name: 'store:inventory:locations:read',
      description: 'Read inventory locations',
      path: '/api/store/inventory/locations',
      method: 'GET',
    },
    {
      name: 'store:inventory:locations:update',
      description: 'Update inventory locations',
      path: '/api/store/inventory/locations',
      method: 'PATCH',
    },
    {
      name: 'store:inventory:set-default-location',
      description: 'Set a specific inventory location as the store default',
      path: '/api/store/inventory/locations/:id/set-default',
      method: 'PATCH',
    },
    {
      name: 'store:inventory:movements:create',
      description: 'Create inventory movements',
      path: '/api/store/inventory/movements',
      method: 'POST',
    },
    {
      name: 'store:inventory:movements:read',
      description: 'Read inventory movements',
      path: '/api/store/inventory/movements',
      method: 'GET',
    },
    {
      name: 'store:inventory:serial_numbers:create',
      description: 'Create inventory serial numbers',
      path: '/api/store/inventory/serial-numbers',
      method: 'POST',
    },
    {
      name: 'store:inventory:serial_numbers:delete',
      description: 'Delete inventory serial numbers',
      path: '/api/store/inventory/serial-numbers',
      method: 'DELETE',
    },
    {
      name: 'store:inventory:serial_numbers:read',
      description: 'Read inventory serial numbers',
      path: '/api/store/inventory/serial-numbers',
      method: 'GET',
    },
    {
      name: 'store:inventory:serial_numbers:update',
      description: 'Update inventory serial numbers',
      path: '/api/store/inventory/serial-numbers',
      method: 'PATCH',
    },
    {
      name: 'store:inventory:stock_levels:read',
      description: 'Read inventory stock levels',
      path: '/api/store/inventory/stock-levels',
      method: 'GET',
    },
    {
      name: 'store:inventory:suppliers:create',
      description: 'Create inventory suppliers',
      path: '/api/store/inventory/suppliers/unique-create',
      method: 'POST',
    },
    {
      name: 'store:inventory:suppliers:delete',
      description: 'Delete inventory suppliers',
      path: '/api/store/inventory/suppliers',
      method: 'DELETE',
    },
    {
      name: 'store:inventory:suppliers:read',
      description: 'Read inventory suppliers',
      path: '/api/store/inventory/suppliers/unique-read',
      method: 'GET',
    },
    {
      name: 'store:inventory:suppliers:update',
      description: 'Update inventory suppliers',
      path: '/api/store/inventory/suppliers',
      method: 'PATCH',
    },
    {
      name: 'store:orders:order_flow:create',
      description: 'Create orders order flow',
      path: '/api/store/orders/order-flow',
      method: 'POST',
    },
    {
      name: 'store:orders:order_flow:read',
      description: 'Read orders order flow',
      path: '/api/store/orders/order-flow',
      method: 'GET',
    },
    {
      name: 'store:orders:order_flow:reactivate',
      description: 'Reactivate a previously cancelled order',
      path: '/api/store/orders/:orderId/flow/reactivate',
      method: 'POST',
    },
    // 1060 paso 2 — reversa de entrega de ítem (restock/merma). Permiso
    // propio (no hereda `order_flow:create`): reversar mueve inventario o
    // declara merma, así que solo cashier/admin/owner. waiter/employee usan
    // listas explícitas y quedan en deny-by-default (no se agregan ahí).
    {
      name: 'store:orders:order_flow:cancel_delivered',
      description:
        'Cancelar un producto ya entregado (vuelve al inventario o queda como merma auditada) — solo cashier/admin/owner',
      path: '/api/store/orders/:orderId/flow/items/:orderItemId/cancel-delivered',
      method: 'POST',
    },
    {
      name: 'store:orders:purchase_orders:approve',
      description: 'Approve orders purchase orders',
      path: '/api/store/orders/purchase-orders',
      method: 'PATCH',
    },
    {
      name: 'store:orders:purchase_orders:cancel',
      description: 'Cancel orders purchase orders',
      path: '/api/store/orders/purchase-orders/:id/cancel',
      method: 'PATCH',
    },
    {
      name: 'store:orders:purchase_orders:create',
      description: 'Create orders purchase orders',
      path: '/api/store/orders/purchase-orders',
      method: 'POST',
    },
    {
      name: 'store:orders:purchase_orders:delete',
      description: 'Delete orders purchase orders',
      path: '/api/store/orders/purchase-orders',
      method: 'DELETE',
    },
    {
      name: 'store:orders:purchase_orders:read',
      description: 'Read orders purchase orders',
      path: '/api/store/orders/purchase-orders',
      method: 'GET',
    },
    {
      name: 'store:orders:purchase_orders:receive',
      description: 'Receive orders purchase orders',
      path: '/api/store/orders/purchase-orders/:id/receive',
      method: 'PATCH',
    },
    {
      name: 'store:orders:purchase_orders:update',
      description: 'Update orders purchase orders',
      path: '/api/store/orders/purchase-orders/:id',
      method: 'PATCH',
    },
    {
      name: 'store:orders:purchase_orders:pay',
      description: 'Register payments for purchase orders',
      path: '/api/store/orders/purchase-orders/:id/payments',
      method: 'POST',
    },
    {
      name: 'store:orders:purchase_orders:attach',
      description: 'Upload and manage purchase order attachments',
      path: '/api/store/orders/purchase-orders/:id/attachments',
      method: 'POST',
    },
    {
      name: 'store:orders:return_orders:cancel',
      description: 'Cancel orders return orders',
      path: '/api/store/orders/return-orders',
      method: 'PATCH',
    },
    {
      name: 'store:orders:return_orders:create',
      description: 'Create orders return orders',
      path: '/api/store/orders/return-orders',
      method: 'POST',
    },
    {
      name: 'store:orders:return_orders:delete',
      description: 'Delete orders return orders',
      path: '/api/store/orders/return-orders',
      method: 'DELETE',
    },
    {
      name: 'store:orders:return_orders:process',
      description: 'Process orders return orders',
      path: '/api/store/orders/return-orders/:id/process',
      method: 'PATCH',
    },
    {
      name: 'store:orders:return_orders:read',
      description: 'Read orders return orders',
      path: '/api/store/orders/return-orders',
      method: 'GET',
    },
    {
      name: 'store:orders:return_orders:update',
      description: 'Update orders return orders',
      path: '/api/store/orders/return-orders/:id',
      method: 'PATCH',
    },
    // Los permisos `store:orders:sales_orders:*` se retiraron junto con el CRUD
    // `store/orders/sales-orders` (implementación deprecada, sin UI y sin datos).
    // Las tablas `sales_orders`/`sales_order_items` y la FK `sales_order_id`
    // siguen vivas: despacho, facturación y rutas las leen.
    {
      name: 'store:promotions:cancel',
      description: 'Cancel promotions',
      path: '/api/store/promotions',
      method: 'PATCH',
    },

    // Cajas
    {
      name: 'store:cash_registers:read',
      description: 'Leer cajas y sesiones',
      path: '/api/store/cash-registers/unique-read',
      method: 'GET',
    },
    {
      name: 'store:cash_registers:create',
      description: 'Crear caja',
      path: '/api/store/cash-registers/unique-create',
      method: 'POST',
    },
    {
      name: 'store:cash_registers:update',
      description: 'Actualizar caja',
      path: '/api/store/cash-registers/:id/unique-update',
      method: 'PUT',
    },
    {
      name: 'store:cash_registers:delete',
      description: 'Eliminar/desactivar caja',
      path: '/api/store/cash-registers/:id/unique-delete',
      method: 'DELETE',
    },
    // Estaciones de preparación (KDS) — QUI-651.
    // Espejo de los permisos de caja, con una separación deliberada: la estación
    // y su turno son recursos distintos. Un jefe de cocina puede configurar
    // estaciones sin operar turnos, y un cocinero opera turnos sin poder crear
    // ni borrar estaciones.
    {
      name: 'store:kds:read',
      description: 'Leer estaciones de cocina',
      path: '/api/store/kds/unique-read',
      method: 'GET',
    },
    {
      name: 'store:kds:create',
      description: 'Crear estación de cocina',
      path: '/api/store/kds/unique-create',
      method: 'POST',
    },
    {
      name: 'store:kds:update',
      description: 'Actualizar estación de cocina',
      path: '/api/store/kds/:id/unique-update',
      method: 'PUT',
    },
    {
      name: 'store:kds:delete',
      description: 'Desactivar estación de cocina',
      path: '/api/store/kds/:id/unique-delete',
      method: 'DELETE',
    },
    {
      name: 'store:kds_sessions:read',
      description: 'Leer turnos de estación y su consumo de insumos',
      path: '/api/store/kds-sessions/unique-read',
      method: 'GET',
    },
    {
      name: 'store:kds_sessions:create',
      description: 'Abrir turno de estación',
      path: '/api/store/kds-sessions/open',
      method: 'POST',
    },
    {
      name: 'store:kds_sessions:update',
      description: 'Cerrar turno de estación',
      path: '/api/store/kds-sessions/:id/close',
      method: 'POST',
    },
    {
      name: 'store:cash_registers:open_session',
      description: 'Abrir sesión de caja',
      path: '/api/store/cash-registers/sessions/open',
      method: 'POST',
    },
    {
      name: 'store:cash_registers:close_session',
      description: 'Cerrar sesión de caja',
      path: '/api/store/cash-registers/sessions/:id/close',
      method: 'POST',
    },
    {
      name: 'store:cash_registers:movements',
      description: 'Gestionar movimientos de caja (entrada/salida de efectivo)',
      path: '/api/store/cash-registers/sessions/:id/movements',
      method: 'POST',
    },
    {
      name: 'store:cash_registers:reports',
      description: 'Ver reportes de sesión de caja',
      path: '/api/store/cash-registers/sessions/:id/report',
      method: 'GET',
    },

    // Vendix Print: configurar es de dueño/admin/gerente; `print` lo llevan los
    // roles que ya imprimen; ticket y factura piden además poder abrirlos, así que
    // cocina solo maneja comandas (migración 20270427091000_vendix_print_permissions).
    {
      name: 'store:vendix_print:read',
      description: 'Ver equipos, impresoras y reglas de Vendix Print',
      path: '/api/store/vendix-print/agents',
      method: 'GET',
    },
    {
      name: 'store:vendix_print:manage',
      description: 'Vincular equipos y configurar impresoras y reglas de Vendix Print',
      path: '/api/store/vendix-print/pairing-codes',
      method: 'POST',
    },
    {
      name: 'store:vendix_print:print',
      description: 'Enviar a imprimir con Vendix Print y resolver fallas de impresión',
      path: '/api/store/vendix-print/jobs',
      method: 'POST',
    },

    // Nómina - Empleados
    {
      name: 'store:payroll:employees:create',
      description: 'Crear empleados',
      path: '/api/store/payroll/employees',
      method: 'POST',
    },
    {
      name: 'store:payroll:employees:read',
      description: 'Leer empleados',
      path: '/api/store/payroll/employees',
      method: 'GET',
    },
    {
      name: 'store:payroll:employees:update',
      description: 'Actualizar empleados',
      path: '/api/store/payroll/employees',
      method: 'PATCH',
    },
    {
      name: 'store:payroll:employees:bulk:upload',
      description: 'Carga masiva de empleados',
      path: '/api/store/payroll/employees/bulk/upload',
      method: 'POST',
    },
    {
      name: 'store:payroll:employees:bulk:template',
      description: 'Descargar plantilla carga masiva empleados',
      path: '/api/store/payroll/employees/bulk/template/download',
      method: 'GET',
    },
    // Nómina - Liquidaciones
    {
      name: 'store:payroll:runs:create',
      description: 'Crear liquidaciones de nómina',
      path: '/api/store/payroll/runs',
      method: 'POST',
    },
    {
      name: 'store:payroll:runs:read',
      description: 'Leer liquidaciones de nómina',
      path: '/api/store/payroll/runs',
      method: 'GET',
    },
    {
      name: 'store:payroll:runs:manage',
      description:
        'Gestionar liquidaciones (calcular, aprobar, enviar, pagar, cancelar)',
      path: '/api/store/payroll/runs',
      method: 'PATCH',
    },
    // Nómina - Reglas
    {
      name: 'store:payroll:rules:read',
      description: 'Leer reglas de nómina',
      path: '/api/store/payroll/rules',
      method: 'GET',
    },
    {
      name: 'store:payroll:rules:update',
      description: 'Actualizar reglas de nómina',
      path: '/api/store/payroll/rules',
      method: 'PATCH',
    },
    // Nómina - Adelantos
    {
      name: 'store:payroll:advances:read',
      description: 'Leer adelantos de empleados',
      path: '/api/store/payroll/advances',
      method: 'GET',
    },
    {
      name: 'store:payroll:advances:create',
      description: 'Crear adelantos de empleados',
      path: '/api/store/payroll/advances',
      method: 'POST',
    },
    {
      name: 'store:payroll:advances:approve',
      description: 'Aprobar/rechazar adelantos',
      path: '/api/store/payroll/advances/:id/approve',
      method: 'PATCH',
    },
    {
      name: 'store:payroll:advances:manage',
      description: 'Gestionar adelantos (cancelar, pagos manuales)',
      path: '/api/store/payroll/advances/:id/cancel',
      method: 'PATCH',
    },
    // Nómina - Novedades (horas extra, recargos, incapacidades, licencias, bonos)
    {
      name: 'store:payroll:novelties:read',
      description: 'Leer novedades de nómina',
      path: '/api/store/payroll/novelties',
      method: 'GET',
    },
    {
      name: 'store:payroll:novelties:create',
      description: 'Crear novedades de nómina',
      path: '/api/store/payroll/novelties',
      method: 'POST',
    },
    {
      name: 'store:payroll:novelties:update',
      description: 'Actualizar novedades de nómina (solo pendientes)',
      path: '/api/store/payroll/novelties/:id',
      method: 'PATCH',
    },
    {
      name: 'store:payroll:novelties:delete',
      description: 'Eliminar novedades de nómina (solo pendientes)',
      path: '/api/store/payroll/novelties/:id',
      method: 'DELETE',
    },
    // Nómina - Liquidaciones de empleado (prestaciones sociales)
    {
      name: 'store:payroll:settlements:read',
      description: 'Leer liquidaciones de empleado',
      path: '/api/store/payroll/settlements',
      method: 'GET',
    },
    {
      name: 'store:payroll:settlements:create',
      description: 'Crear liquidaciones de empleado',
      path: '/api/store/payroll/settlements',
      method: 'POST',
    },
    {
      name: 'store:payroll:settlements:manage',
      description:
        'Gestionar liquidaciones (recalcular, aprobar, pagar, cancelar)',
      path: '/api/store/payroll/settlements',
      method: 'PATCH',
    },
    // Nómina - Configuración mínima (wizard PayrollConfigStep)
    {
      name: 'store:payroll:settings:read',
      description:
        'Leer configuración mínima de nómina (periodicidad, parafiscales, PILA)',
      path: '/api/store/payroll/settings',
      method: 'GET',
    },
    {
      name: 'store:payroll:settings:write',
      description:
        'Actualizar configuración mínima de nómina (periodicidad, parafiscales, PILA)',
      path: '/api/store/payroll/settings',
      method: 'PUT',
    },
    {
      name: 'organization:payroll:settings:read',
      description: 'Leer configuración mínima de nómina a nivel organización',
      path: '/api/organization/payroll/settings',
      method: 'GET',
    },
    {
      name: 'organization:payroll:settings:write',
      description:
        'Actualizar configuración mínima de nómina a nivel organización',
      path: '/api/organization/payroll/settings',
      method: 'PUT',
    },
    {
      name: 'organization:payroll:reports:read',
      description: 'Leer reportes de nómina a nivel organización',
      path: '/api/organization/reports/payroll',
      method: 'GET',
    },

    {
      name: 'superadmin:stores:create',
      description: 'Create stores',
      path: '/api/store/stores/unique-create',
      method: 'POST',
    },
    {
      name: 'superadmin:stores:delete',
      description: 'Delete stores',
      path: '/api/store/stores',
      method: 'DELETE',
    },
    {
      name: 'superadmin:stores:read',
      description: 'Read stores',
      path: '/api/store/stores/unique-read',
      method: 'GET',
    },
    {
      name: 'superadmin:stores:update',
      description: 'Update stores',
      path: '/api/store/stores',
      method: 'PATCH',
    },

    // ──── Roles y usuarios de plataforma (QUI-72) ────
    //
    // DECLARATIVOS POR AHORA. `SuperadminRolesController` y
    // `SuperadminUsersController` se protegen hoy con
    // `@UseGuards(RolesGuard)` + `@Roles(SUPER_ADMIN)`; `PermissionsGuard` NO
    // está registrado en ellos, así que estos nombres todavía no se evalúan en
    // runtime. Se siembran igual para que el día que se registre el guard los
    // `@Permissions(...)` que esos controladores YA declaran encuentren su fila
    // y nada devuelva 403 por catálogo faltante.
    //
    // Se asignan EXCLUSIVAMENTE a super_admin (ver exclusiones en los filtros
    // de owner y manager más abajo).
    {
      name: 'superadmin:roles:create',
      description: 'Crear roles del catálogo global de plataforma',
      path: '/api/superadmin/roles',
      method: 'POST',
    },
    {
      name: 'superadmin:roles:read',
      description: 'Leer roles del catálogo global de plataforma',
      path: '/api/superadmin/roles',
      method: 'GET',
    },
    {
      name: 'superadmin:roles:update',
      description:
        'Actualizar roles de plataforma (incl. sus permisos y usuarios)',
      path: '/api/superadmin/roles/:id',
      method: 'PATCH',
    },
    {
      name: 'superadmin:roles:delete',
      description: 'Eliminar roles del catálogo global de plataforma',
      path: '/api/superadmin/roles/:id',
      method: 'DELETE',
    },
    {
      name: 'superadmin:users:read',
      description: 'Leer usuarios de cualquier tenant desde la plataforma',
      path: '/api/superadmin/users',
      method: 'GET',
    },
    {
      name: 'superadmin:users:update',
      description:
        'Actualizar usuarios de cualquier tenant desde la plataforma (incl. sus roles)',
      path: '/api/superadmin/users/:id',
      method: 'PATCH',
    },

    // ──── Métodos de pago del catálogo de plataforma (QUI-747) ────
    //
    // DEFENSA EN PROFUNDIDAD. El servicio `SystemPaymentMethodsService` ya
    // filtra `is_active=true` para no-super_admin en lecturas y lanza
    // `ForbiddenException` en escrituras (service.ts:79, 109, 134, 160), así
    // que el riesgo inmediato era bajo. Pero ese check es blando: depende de
    // que cada método nuevo del servicio repita la verificación. `PermissionsGuard`
    // cierra la puerta a nivel de controller, antes de tocar el servicio, con
    // la misma convención `superadmin:<recurso>:<acción>` que ya usan
    // `superadmin:stores:*` y `superadmin:roles:*`.
    //
    // Se asignan EXCLUSIVAMENTE al rol `super_admin` (ver filtro
    // `!p.name.startsWith('superadmin:')` en la asignación a owner).
    {
      name: 'superadmin:system_payment_methods:read',
      description:
        'Leer el catálogo de métodos de pago de plataforma (todos, incluidos inactivos)',
      path: '/api/system-payment-methods',
      method: 'GET',
    },
    {
      name: 'superadmin:system_payment_methods:write',
      description:
        'Crear, actualizar, alternar y eliminar métodos de pago del catálogo de plataforma',
      path: '/api/system-payment-methods',
      method: 'POST',
    },

    // ──── Cuentas por Cobrar (Cartera) ────
    {
      name: 'store:accounts_receivable:read',
      description: 'Ver cuentas por cobrar',
      path: '/api/store/accounts-receivable',
      method: 'GET',
    },
    {
      name: 'store:accounts_receivable:payment',
      description: 'Registrar cobro en cartera',
      path: '/api/store/accounts-receivable/:id/payment',
      method: 'POST',
    },
    {
      name: 'store:accounts_receivable:agreement',
      description: 'Crear acuerdo de pago',
      path: '/api/store/accounts-receivable/:id/agreement',
      method: 'POST',
    },
    {
      name: 'store:accounts_receivable:write_off',
      description: 'Castigo de cartera',
      path: '/api/store/accounts-receivable/:id/write-off',
      method: 'POST',
    },
    {
      // QUI-1113: registrar gestiones de cobro (llamadas, mensajes, visitas).
      name: 'store:accounts_receivable:collection',
      description: 'Registrar gestiones de cobro en cartera',
      path: '/api/store/accounts-receivable/:id/collection-activities',
      method: 'POST',
    },
    {
      // Importador universal (u3-12, D17): lo pide junto con crear y publicar
      // asientos. Dueño, administrador y supervisor fiscal; el gerente no.
      name: 'store:accounts_receivable:import_opening',
      description: 'Importar los saldos iniciales de cartera de clientes',
      path: '/api/store/accounts-receivable/import-opening',
      method: 'POST',
    },

    // ──── Cuentas por Pagar (CxP) ────
    {
      name: 'store:accounts_payable:read',
      description: 'Ver cuentas por pagar',
      path: '/api/store/accounts-payable',
      method: 'GET',
    },
    {
      name: 'store:accounts_payable:payment',
      description: 'Registrar pago a proveedor',
      path: '/api/store/accounts-payable/:id/payment',
      method: 'POST',
    },
    {
      name: 'store:accounts_payable:schedule',
      description: 'Programar pago a proveedor',
      path: '/api/store/accounts-payable/:id/schedule',
      method: 'POST',
    },
    {
      name: 'store:accounts_payable:export',
      description: 'Exportar lote bancario de CxP',
      path: '/api/store/accounts-payable/batch-export',
      method: 'POST',
    },
    {
      name: 'store:accounts_payable:write_off',
      description: 'Castigo de CxP',
      path: '/api/store/accounts-payable/:id/write-off',
      method: 'POST',
    },
    {
      // Importador universal (u3-12, D17): lo pide junto con crear y publicar
      // asientos. Dueño, administrador y supervisor fiscal; el gerente no.
      name: 'store:accounts_payable:import_opening',
      description: 'Importar los saldos iniciales de cuentas por pagar',
      path: '/api/store/accounts-payable/import-opening',
      method: 'POST',
    },

    // ──── Wallets ────
    {
      name: 'store:wallets:read',
      description: 'Ver wallets de clientes',
      path: '/api/store/wallets',
      method: 'GET',
    },
    {
      name: 'store:wallets:topup',
      description: 'Recargar wallet de cliente',
      path: '/api/store/wallets/:customerId/topup',
      method: 'POST',
    },
    {
      name: 'store:wallets:adjust',
      description: 'Ajustar wallet de cliente',
      path: '/api/store/wallets/:customerId/adjust',
      method: 'POST',
    },

    // ──── Comisiones ────
    {
      name: 'store:commissions:read',
      description: 'Ver reglas y cálculos de comisiones',
      path: '/api/store/commissions',
      method: 'GET',
    },
    {
      name: 'store:commissions:manage',
      description: 'Gestionar reglas de comisiones',
      path: '/api/store/commissions/rules',
      method: 'POST',
    },

    // ──── Cola Virtual ────
    {
      name: 'store:customer_queue:read',
      description: 'Ver cola virtual de clientes',
      path: '/api/store/customer-queue',
      method: 'GET',
    },
    {
      name: 'store:customer_queue:manage',
      description: 'Gestionar cola virtual (seleccionar, consumir, cancelar)',
      path: '/api/store/customer-queue/:id',
      method: 'POST',
    },

    // ──── Exógenos (DIAN) ────
    {
      name: 'exogenous:read',
      description: 'Leer reportes exógenos',
      path: '/api/store/exogenous/reports',
      method: 'GET',
    },
    {
      name: 'exogenous:write',
      description: 'Generar y enviar reportes exógenos',
      path: '/api/store/exogenous/reports/generate',
      method: 'POST',
    },
    // FF1 (R2 · DT-49, A3 · DT-85): permiso propio de la configuración de
    // formatos por año; la vista previa llega con FF2.
    {
      name: 'store:exogenous:config:read',
      description: 'Consultar la configuración de formatos de exógena por año',
      path: '/api/store/exogenous/config/:year',
      method: 'GET',
    },
    {
      name: 'store:exogenous:config:write',
      description: 'Editar la configuración de formatos de exógena por año',
      path: '/api/store/exogenous/config/:year/:format_code',
      method: 'POST',
    },
    {
      name: 'store:exogenous:preview',
      description: 'Ver la vista previa y las validaciones de la exógena',
      path: '/api/store/exogenous/preview/:year/:format_code',
      method: 'POST',
    },

    // ──── Paystubs (Nómina) ────
    {
      name: 'payroll:read',
      description: 'Leer comprobantes de nómina',
      path: '/api/store/payroll/items/:id/payslip',
      method: 'GET',
    },
    {
      name: 'payroll:write',
      description: 'Generar comprobantes de nómina',
      path: '/api/store/payroll/runs/:id/generate-payslips',
      method: 'POST',
    },

    // ──── ICA ────
    {
      name: 'taxes:ica:read',
      description: 'Leer tasas y calcular ICA',
      path: '/api/store/taxes/ica/rates',
      method: 'GET',
    },
    {
      name: 'taxes:ica:report',
      description: 'Generar reportes de ICA',
      path: '/api/store/taxes/ica/report',
      method: 'GET',
    },

    // ──── Retención en la Fuente ────
    {
      name: 'withholding:read',
      description: 'Leer conceptos y valores de retención',
      path: '/api/store/withholding-tax/concepts',
      method: 'GET',
    },
    {
      name: 'withholding:write',
      description: 'Crear y actualizar conceptos de retención',
      path: '/api/store/withholding-tax/concepts',
      method: 'POST',
    },
    {
      name: 'withholding:delete',
      description: 'Eliminar conceptos de retención',
      path: '/api/store/withholding-tax/concepts/:id',
      method: 'DELETE',
    },

    // ──── Conciliación Bancaria ────
    {
      name: 'store:accounting:bank_reconciliation:read',
      description: 'Leer cuentas bancarias, transacciones y conciliaciones',
      path: '/api/store/accounting/bank-reconciliation/accounts',
      method: 'GET',
    },
    {
      name: 'store:accounting:bank_reconciliation:create',
      description:
        'Crear cuentas bancarias, importar transacciones y conciliaciones',
      path: '/api/store/accounting/bank-reconciliation/accounts',
      method: 'POST',
    },
    {
      name: 'store:accounting:bank_reconciliation:update',
      description: 'Actualizar cuentas bancarias, matcher y conciliaciones',
      path: '/api/store/accounting/bank-reconciliation/reconciliations/:id/auto-match',
      method: 'POST',
    },
    {
      name: 'store:accounting:bank_reconciliation:delete',
      description: 'Eliminar cuentas bancarias, transacciones y conciliaciones',
      path: '/api/store/accounting/bank-reconciliation/accounts/:id',
      method: 'DELETE',
    },
    {
      name: 'store:accounting:bank_reconciliation:reopen',
      description: 'Reabrir una conciliación bancaria cerrada',
      path: '/api/store/accounting/bank-reconciliation/reconciliations/:id/reopen',
      method: 'POST',
    },
    // T37.7: aprobar, registrar o descartar ajustes de la conciliación.
    {
      name: 'store:accounting:bank_reconciliation:approve_adjustments',
      description: 'Aprobar los ajustes de la conciliación bancaria',
      path: '/api/store/accounting/bank-reconciliation/reconciliations/:id/adjustments/approve',
      method: 'POST',
    },

    // ──── Presupuestos ────
    {
      name: 'store:accounting:budgets:read',
      description: 'Leer presupuestos y reportes de variación',
      path: '/api/store/accounting/budgets',
      method: 'GET',
    },
    {
      name: 'store:accounting:budgets:create',
      description: 'Crear presupuestos',
      path: '/api/store/accounting/budgets',
      method: 'POST',
    },
    {
      name: 'store:accounting:budgets:update',
      description: 'Actualizar, aprobar, activar y cerrar presupuestos',
      path: '/api/store/accounting/budgets/:id',
      method: 'PATCH',
    },
    {
      name: 'store:accounting:budgets:delete',
      description: 'Eliminar presupuestos',
      path: '/api/store/accounting/budgets/:id',
      method: 'DELETE',
    },

    // ──── Consolidación Contable ────
    {
      name: 'store:accounting:consolidation:read',
      description: 'Leer sesiones, transacciones y reportes de consolidación',
      path: '/api/store/accounting/consolidation/sessions',
      method: 'GET',
    },
    {
      name: 'store:accounting:consolidation:write',
      description: 'Crear, iniciar y gestionar sesiones de consolidación',
      path: '/api/store/accounting/consolidation/sessions',
      method: 'POST',
    },

    // ──── Activos Fijos ────
    {
      name: 'store:accounting:fixed_assets:read',
      description: 'Leer activos fijos, categorías y reportes',
      path: '/api/store/accounting/fixed-assets',
      method: 'GET',
    },
    {
      name: 'store:accounting:fixed_assets:write',
      description: 'Crear, actualizar, depreciar y retirar activos fijos',
      path: '/api/store/accounting/fixed-assets',
      method: 'POST',
    },
    {
      name: 'store:accounting:fixed_assets:delete',
      description: 'Eliminar activos fijos y categorías',
      path: '/api/store/accounting/fixed-assets/:id',
      method: 'DELETE',
    },

    // ===== SaaS Subscriptions =====
    // Store-level: tienda ve/gestiona su propia suscripción
    {
      name: 'subscriptions:read',
      description: 'Ver la suscripción de la tienda',
      path: '/api/store/subscriptions/*',
      method: 'GET',
    },
    {
      name: 'subscriptions:write',
      description: 'Suscribir, cambiar o cancelar plan de la tienda',
      path: '/api/store/subscriptions/*',
      method: 'POST',
    },

    // Reseller (organización partner)
    {
      name: 'reseller:plans:read',
      description: 'Ver overrides de planes del partner',
      path: '/api/organization/reseller/plans',
      method: 'GET',
    },
    {
      name: 'reseller:plans:write',
      description: 'Crear/actualizar/eliminar overrides de planes del partner',
      path: '/api/organization/reseller/plans',
      method: 'POST',
    },
    {
      name: 'reseller:commissions:read',
      description: 'Ver comisiones y payouts del partner',
      path: '/api/organization/reseller/commissions/*',
      method: 'GET',
    },
    {
      name: 'reseller:branding:read',
      description: 'Ver configuración de branding del partner',
      path: '/api/organization/reseller/branding',
      method: 'GET',
    },
    {
      name: 'reseller:branding:write',
      description: 'Actualizar configuración de branding del partner',
      path: '/api/organization/reseller/branding',
      method: 'PUT',
    },

    // Superadmin: gestión global de SaaS
    {
      name: 'superadmin:subscriptions:read',
      description: 'Ver suscripciones activas y dunning',
      path: '/api/superadmin/subscriptions/*',
      method: 'GET',
    },
    {
      name: 'superadmin:subscriptions:update',
      description:
        'Acciones de gestión sobre suscripciones (remind, force cancel)',
      path: '/api/superadmin/subscriptions/dunning/:id/*',
      method: 'POST',
    },
    {
      name: 'superadmin:subscriptions:plans:read',
      description: 'Ver planes SaaS',
      path: '/api/superadmin/subscriptions/plans',
      method: 'GET',
    },
    {
      name: 'superadmin:subscriptions:plans:create',
      description: 'Crear planes SaaS',
      path: '/api/superadmin/subscriptions/plans',
      method: 'POST',
    },
    {
      name: 'superadmin:subscriptions:plans:update',
      description: 'Actualizar planes SaaS',
      path: '/api/superadmin/subscriptions/plans/:id',
      method: 'PATCH',
    },
    {
      name: 'superadmin:subscriptions:plans:delete',
      description: 'Archivar/eliminar planes SaaS',
      path: '/api/superadmin/subscriptions/plans/:id',
      method: 'DELETE',
    },
    {
      name: 'superadmin:subscriptions:partners:read',
      description: 'Ver partners y overrides',
      path: '/api/superadmin/subscriptions/partners',
      method: 'GET',
    },
    {
      name: 'superadmin:subscriptions:partners:update',
      description: 'Toggle partner, margin cap y overrides',
      path: '/api/superadmin/subscriptions/partners/*',
      method: 'PATCH',
    },
    {
      name: 'superadmin:subscriptions:promotional:read',
      description: 'Ver planes promocionales',
      path: '/api/superadmin/subscriptions/promotional',
      method: 'GET',
    },
    {
      name: 'superadmin:subscriptions:promotional:create',
      description: 'Crear planes promocionales',
      path: '/api/superadmin/subscriptions/promotional',
      method: 'POST',
    },
    {
      name: 'superadmin:subscriptions:promotional:update',
      description: 'Actualizar planes promocionales',
      path: '/api/superadmin/subscriptions/promotional/:id',
      method: 'PATCH',
    },
    {
      name: 'superadmin:subscriptions:promotional:delete',
      description: 'Eliminar planes promocionales',
      path: '/api/superadmin/subscriptions/promotional/:id',
      method: 'DELETE',
    },
    {
      name: 'superadmin:subscriptions:payouts:read',
      description: 'Ver batches de payouts a partners',
      path: '/api/superadmin/subscriptions/payouts',
      method: 'GET',
    },
    {
      name: 'superadmin:subscriptions:payouts:update',
      description: 'Aprobar/marcar como pagados los batches',
      path: '/api/superadmin/subscriptions/payouts/:id/*',
      method: 'PATCH',
    },
    {
      name: 'superadmin:subscriptions:events:read',
      description: 'Auditar eventos de suscripciones',
      path: '/api/superadmin/subscriptions/events',
      method: 'GET',
    },
    {
      name: 'superadmin:subscriptions:gateway:read',
      description: 'Ver configuración (enmascarada) de la pasarela SaaS',
      path: '/api/superadmin/subscriptions/gateway/:processor',
      method: 'GET',
    },
    {
      name: 'superadmin:subscriptions:gateway:write',
      description: 'Crear/actualizar credenciales de la pasarela SaaS',
      path: '/api/superadmin/subscriptions/gateway/:processor',
      method: 'PATCH',
    },
    {
      name: 'superadmin:subscriptions:gateway:test',
      description: 'Probar conexión con la pasarela SaaS',
      path: '/api/superadmin/subscriptions/gateway/:processor/test',
      method: 'POST',
    },
    {
      name: 'superadmin:subscriptions:fiscal:read',
      description: 'Ver configuración y registro de facturación DIAN SaaS',
      path: '/api/superadmin/subscriptions/fiscal/*',
      method: 'GET',
    },
    {
      name: 'superadmin:subscriptions:fiscal:write',
      description: 'Configurar, probar y reintentar facturación DIAN SaaS',
      path: '/api/superadmin/subscriptions/fiscal/*',
      method: 'POST',
    },
    {
      name: 'superadmin:fiscal:accounting',
      description:
        'Gestionar la contabilidad interna de Vendix (PUC, journal entries, account mappings, fiscal periods)',
      path: '/api/super-admin/fiscal/accounting/*',
      method: 'GET',
    },
    {
      name: 'superadmin:fiscal:reports',
      description:
        'Consultar reportes contables de Vendix (balance de prueba, balance general, estado de resultados, libro mayor)',
      path: '/api/super-admin/fiscal/accounting/reports/*',
      method: 'GET',
    },
    {
      name: 'superadmin:fiscal:obligations',
      description:
        'Gestionar obligaciones fiscales de Vendix (IVA, retefuente, ICA, exogena) — listar, cambiar estado, marcar presentado',
      path: '/api/super-admin/fiscal/obligations*',
      method: 'GET',
    },
    {
      name: 'superadmin:fiscal:declarations',
      description:
        'Gestionar borradores de declaraciones tributarias de Vendix (crear, regenerar, finalizar)',
      path: '/api/super-admin/fiscal/declarations*',
      method: 'GET',
    },
    {
      name: 'superadmin:fiscal:closes',
      description:
        'Ejecutar y gestionar cierres fiscales mensuales de Vendix (iniciar, correr checks, completar, reabrir)',
      path: '/api/super-admin/fiscal/closes*',
      method: 'GET',
    },
    {
      name: 'superadmin:fiscal:evidence',
      description:
        'Adjuntar y gestionar evidencia fiscal (soportes PDF) para obligaciones/declaraciones/cierres de Vendix',
      path: '/api/super-admin/fiscal/evidence*',
      method: 'GET',
    },
    {
      name: 'superadmin:fiscal:rules',
      description:
        'Leer y actualizar conjuntos de reglas fiscales (fiscal_rule_sets) de la plataforma Vendix',
      path: '/api/super-admin/fiscal/rules*',
      method: 'GET',
    },
    {
      name: 'superadmin:fiscal:rules:manage:create',
      description:
        'Crear, activar y archivar conjuntos de reglas fiscales (fiscal_rule_sets) de la plataforma Vendix',
      path: '/api/super-admin/fiscal/rules*',
      method: 'POST',
    },
    {
      name: 'superadmin:fiscal:rules:manage:update',
      description:
        'Editar conjuntos de reglas fiscales (fiscal_rule_sets) de la plataforma Vendix',
      path: '/api/super-admin/fiscal/rules*',
      method: 'PATCH',
    },
    {
      name: 'superadmin:fiscal:identity:read',
      description:
        'Leer la identidad legal/tributaria (fiscal_data) de la plataforma Vendix (NIT, responsabilidades DIAN, periodicidad IVA)',
      path: '/api/super-admin/fiscal/identity/fiscal-data',
      method: 'GET',
    },
    {
      name: 'superadmin:fiscal:identity:write',
      description:
        'Editar la identidad legal/tributaria (fiscal_data) de la plataforma Vendix (NIT, responsabilidades DIAN, periodicidad IVA)',
      path: '/api/super-admin/fiscal/identity/fiscal-data',
      method: 'PATCH',
    },
    {
      name: 'superadmin:fiscal:audit',
      description:
        'Consultar el audit trail fiscal de la plataforma (fiscal_operation_events) — eventos de obligaciones, declaraciones, cierres',
      path: '/api/super-admin/fiscal/audit*',
      method: 'GET',
    },
    {
      name: 'superadmin:fiscal:invoicing',
      description:
        'Gestionar documentos soporte de proveedor (facturas recibidas): CRUD, aprobar, marcar pagado, anular, subir PDF',
      path: '/api/super-admin/fiscal/invoicing/*',
      method: 'GET',
    },
    {
      name: 'superadmin:invoicing:received:events:read',
      description: 'Consultar la cola y el detalle de habilitación DIAN de eventos de comprador entre organizaciones',
      path: '/api/super-admin/fiscal/invoicing/received-documents/buyer-event-enablement',
      method: 'GET',
    },
    {
      name: 'superadmin:invoicing:received:events:verify',
      description: 'Verificar como plataforma la habilitación de eventos DIAN de comprador',
      path: '/api/super-admin/fiscal/invoicing/received-documents/buyer-event-enablement/:organizationId/:accountingEntityId/verify',
      method: 'POST',
    },
    {
      name: 'superadmin:invoicing:received:events:suspend',
      description: 'Suspender como plataforma la habilitación de eventos DIAN de comprador',
      path: '/api/super-admin/fiscal/invoicing/received-documents/buyer-event-enablement/:organizationId/:accountingEntityId/suspend',
      method: 'POST',
    },
    // ── Perfiles de facturación de la PLATAFORMA (CP-platform-invoicing-parity B.2)
    //
    // Mismo espejo que los `invoicing:profiles:*` del riel tienda, pero con el
    // prefijo superadmin y rutas centinelas no enrutables. El motivo del
    // centinela es el mismo que `superadmin:tenants:read` arriba: sembrar
    // `/api/superadmin/subscriptions/fiscal/profiles/*` regalaría TODO el
    // namespace (incluidos endpoints legacy) a un rol con sólo :read. Cuatro
    // permisos en lugar de uno para que `set_default` quede separado de
    // `write` — mismo argumento que el controller de tienda documenta.
    {
      name: 'superadmin:fiscal:invoicing:profiles:read',
      description:
        'Ver el catálogo y el detalle de perfiles de facturación del riel plataforma (VENDIX_ADMIN)',
      path: '/api/superadmin/subscriptions/fiscal/profiles/unique-read',
      method: 'GET',
    },
    {
      name: 'superadmin:fiscal:invoicing:profiles:write',
      description:
        'Crear, editar, clonar, activar y desactivar perfiles de facturación del riel plataforma',
      path: '/api/superadmin/subscriptions/fiscal/profiles/unique-write',
      method: 'POST',
    },
    {
      name: 'superadmin:fiscal:invoicing:profiles:set_default',
      description:
        'Marcar un perfil plataforma como predeterminado para su operation_type (transición, no creación)',
      path: '/api/superadmin/subscriptions/fiscal/profiles/unique-set-default',
      method: 'POST',
    },
    {
      name: 'superadmin:fiscal:invoicing:profiles:delete',
      description:
        'Eliminar perfiles plataforma sin versiones comprometidas (los referenciados se desactivan)',
      path: '/api/superadmin/subscriptions/fiscal/profiles/unique-delete',
      method: 'DELETE',
    },
    // ── Consola de tenants del super admin ────────────────────────────────
    //
    // Los `path` son CENTINELAS NO ENRUTABLES (`.../unique-*`), no las rutas
    // reales. `PermissionsGuard` matchea con `currentPath.startsWith(
    // permission.path)`, así que sembrar aquí `/api/superadmin/tenants`
    // regalaría de un golpe TODO lo que cuelgue del namespace —incluida la
    // subida del `.p12` de un cliente— a cualquier rol que tuviera el permiso
    // de solo lectura. Con un centinela, el único match posible es por nombre
    // (`hasNamedPermission`), que es granular. Mismo patrón que
    // `superadmin:stores:create` / `:read` y la contención de QUI-600.
    //
    // No hace falta asignarlos: super_admin recibe `allPermissions`, y owner,
    // admin y manager los excluyen por el filtro `!startsWith('superadmin:')`.
    {
      name: 'superadmin:tenants:read',
      description:
        'Ver el directorio de tenants y el perfil de configuración de una tienda u organización (sin datos transaccionales)',
      path: '/api/superadmin/tenants/unique-read',
      method: 'GET',
    },
    {
      name: 'superadmin:tenants:dian:read',
      description:
        'Ver la configuración de facturación electrónica DIAN de un tenant y el estado de su set de pruebas',
      path: '/api/superadmin/tenants/unique-dian-read',
      method: 'GET',
    },
    {
      name: 'superadmin:tenants:dian:write',
      description:
        'Crear, editar y eliminar configuraciones DIAN de un tenant, y ejecutar o descartar su set de pruebas de habilitación',
      path: '/api/superadmin/tenants/unique-dian-write',
      method: 'POST',
    },
    {
      name: 'superadmin:tenants:dian:certificate:write',
      description:
        'Subir el certificado .p12 de un tenant. Permiso separado: implica que Vendix custodia material criptográfico ajeno y firma con el NIT del cliente',
      path: '/api/superadmin/tenants/unique-dian-certificate-write',
      method: 'POST',
    },
    {
      name: 'superadmin:tenants:dian:promote',
      description:
        'Promover la facturación electrónica de un tenant a producción. Separado de la escritura general: quema consecutivos autorizados y es irreversible',
      path: '/api/superadmin/tenants/unique-dian-promote',
      method: 'POST',
    },
    {
      name: 'superadmin:tenants:resolutions:read',
      description:
        'Ver las resoluciones DIAN y los rangos de numeración de un tenant (nunca la clave técnica)',
      path: '/api/superadmin/tenants/unique-resolutions-read',
      method: 'GET',
    },
    {
      name: 'superadmin:tenants:resolutions:write',
      description:
        'Crear, editar y eliminar resoluciones DIAN y rangos de numeración de un tenant',
      path: '/api/superadmin/tenants/unique-resolutions-write',
      method: 'POST',
    },
    {
      name: 'superadmin:tenants:settings:read',
      description:
        'Ver la configuración (store_settings / organization_settings) e identidad fiscal de un tenant',
      path: '/api/superadmin/tenants/unique-settings-read',
      method: 'GET',
    },
    {
      name: 'superadmin:tenants:settings:write',
      description:
        'Editar la configuración e identidad fiscal de un tenant a través de SettingsService (respetando sanitización, guards de transición y defaults)',
      path: '/api/superadmin/tenants/unique-settings-write',
      method: 'PATCH',
    },
    {
      name: 'superadmin:social_sales:config:read',
      description: 'Leer configuración Meta para Social Sales',
      path: '/api/superadmin/social-sales/meta/config',
      method: 'GET',
    },
    {
      name: 'superadmin:social_sales:config:write',
      description: 'Actualizar configuración Meta para Social Sales',
      path: '/api/superadmin/social-sales/meta/config',
      method: 'PATCH',
    },
    {
      name: 'superadmin:messaging:prices:read',
      description: 'Leer los precios de mensajería (SMS, WhatsApp y correo)',
      path: '/api/superadmin/messaging/prices/unique-read',
      method: 'GET',
    },
    {
      name: 'superadmin:messaging:prices:write',
      description:
        'Editar los precios de mensajería (SMS, WhatsApp y correo)',
      path: '/api/superadmin/messaging/prices/unique-write',
      method: 'PATCH',
    },
    {
      name: 'superadmin:loyalty:manage',
      description: 'Encender, apagar y bloquear la tarjeta de fidelidad en las tiendas',
      path: '/api/superadmin/loyalty/config',
      method: 'PATCH',
    },
    {
      name: 'superadmin:notification_sounds:read',
      description: 'Ver catálogo global de sonidos de notificación',
      path: '/api/superadmin/notification-sounds',
      method: 'GET',
    },
    {
      name: 'superadmin:notification_sounds:create',
      description: 'Subir nuevos sonidos al catálogo global de notificaciones',
      path: '/api/superadmin/notification-sounds',
      method: 'POST',
    },
    {
      name: 'superadmin:notification_sounds:update',
      description:
        'Actualizar nombre, orden o estado activo de sonidos del catálogo global de notificaciones',
      path: '/api/superadmin/notification-sounds/:id',
      method: 'PATCH',
    },
    {
      name: 'superadmin:notification_sounds:delete',
      description: 'Eliminar sonidos del catálogo global de notificaciones',
      path: '/api/superadmin/notification-sounds/:id',
      method: 'DELETE',
    },
    {
      name: 'super_admin.settings.sync_all',
      description:
        'Sincronizar (migrar) settings de todas las tiendas desde super-admin',
      path: '/api/superadmin/settings/sync-all-stores',
      method: 'POST',
    },

    // ──── Organization Invoicing — read-only fiscal supervision ────
    {
      name: 'organization:invoicing:read',
      description:
        'Leer facturas, resoluciones y resumen de facturación a nivel organización',
      path: '/api/organization/invoicing',
      method: 'GET',
    },
    {
      name: 'organization:invoicing:write',
      description: 'Escribir configuración de facturación a nivel organización',
      path: '/api/organization/invoicing',
      method: 'POST',
    },
    {
      name: 'organization:invoicing:resolutions:read',
      description: 'Leer resoluciones de facturación a nivel organización',
      path: '/api/organization/invoicing/resolutions',
      method: 'GET',
    },
    {
      name: 'organization:invoicing:resolutions:write',
      description:
        'Crear/actualizar/eliminar resoluciones a nivel organización',
      path: '/api/organization/invoicing/resolutions',
      method: 'POST',
    },
    {
      name: 'organization:invoicing:received:read',
      description: 'Leer documentos de proveedores recibidos a nivel organización',
      path: '/api/organization/invoicing/received-documents',
      method: 'GET',
    },
    {
      name: 'organization:invoicing:received:import',
      description: 'Capturar manualmente o importar XML de documentos recibidos de la organización',
      path: '/api/organization/invoicing/received-documents/manual',
      method: 'POST',
    },
    {
      name: 'organization:invoicing:received:review',
      description: 'Revisar datos fiscales de documentos recibidos a nivel organización',
      path: '/api/organization/invoicing/received-documents/:id/review',
      method: 'PATCH',
    },
    {
      name: 'organization:invoicing:received:events:configure',
      description: 'Solicitar la habilitación de eventos DIAN de comprador para la organización',
      path: '/api/organization/invoicing/received-documents/buyer-event-enablement/request',
      method: 'POST',
    },
    {
      name: 'organization:invoicing:received:events:emit',
      description: 'Emitir eventos DIAN de comprador para documentos recibidos de la organización',
      path: '/api/organization/invoicing/received-documents/:id/buyer-events',
      method: 'POST',
    },
    {
      name: 'organization:invoicing:received:connections:configure',
      description: 'Configurar conexiones de recepción de documentos de la organización',
      path: '/api/organization/invoicing/received-documents/connections',
      method: 'GET',
    },
    {
      name: 'organization:invoicing:received:connections:sync',
      description: 'Solicitar o reintentar sincronizaciones de recepción de documentos de la organización',
      path: '/api/organization/invoicing/received-documents/connections/:id/sync',
      method: 'POST',
    },
    {
      name: 'organization:invoicing:received:match:confirm',
      description: 'Confirmar una asignación comercial entre una línea recibida y una orden, recepción o gasto de la organización; no registra recepción física ni contabilización',
      path: '/api/organization/invoicing/received-documents/:id/match-allocations',
      method: 'POST',
    },
    {
      name: 'organization:invoicing:received:match:revoke',
      description: 'Revocar una asignación comercial de línea recibida de la organización, conservando su historial; no revierte inventario ni contabilización',
      path: '/api/organization/invoicing/received-documents/:id/match-allocations/:allocationId/revoke',
      method: 'POST',
    },
    {
      name: 'organization:fiscal:migrate',
      description: 'Aplicar cambios de fiscal_scope de la organización',
      path: '/api/organization/fiscal-scope',
      method: 'POST',
    },
    {
      name: 'organization:fiscal:supervise',
      description: 'Supervisar estado y auditoría fiscal de la organización',
      path: '/api/organization/fiscal-scope',
      method: 'GET',
    },
    {
      name: 'organization:withholding:read',
      description: 'Leer retenciones a nivel organización',
      path: '/api/organization/withholding-tax',
      method: 'GET',
    },
    {
      name: 'organization:withholding:write',
      description: 'Gestionar retenciones a nivel organización',
      path: '/api/organization/withholding-tax',
      method: 'POST',
    },

    // ──── Organization Exógena (DIAN) — CRUD parity twin ────
    {
      name: 'organization:exogenous:read',
      description: 'Leer reportes de información exógena a nivel organización',
      path: '/api/organization/exogenous/reports',
      method: 'GET',
    },
    {
      name: 'organization:exogenous:write',
      description: 'Generar reportes de información exógena a nivel organización',
      path: '/api/organization/exogenous/reports/generate',
      method: 'POST',
    },
    {
      name: 'organization:exogenous:submit',
      description: 'Marcar reportes de exógena como presentados a nivel organización',
      path: '/api/organization/exogenous/reports/:id/submit',
      method: 'POST',
    },
    // FF1 (R2 · DT-49, A3 · DT-85): permiso propio de la configuración de
    // formatos por año; la vista previa llega con FF2.
    {
      name: 'organization:exogenous:config:read',
      description: 'Consultar la configuración de formatos de exógena por año',
      path: '/api/organization/exogenous/config/:year',
      method: 'GET',
    },
    {
      name: 'organization:exogenous:config:write',
      description: 'Editar la configuración de formatos de exógena por año',
      path: '/api/organization/exogenous/config/:year/:format_code',
      method: 'POST',
    },
    {
      name: 'organization:exogenous:preview',
      description: 'Ver la vista previa y las validaciones de la exógena',
      path: '/api/organization/exogenous/preview/:year/:format_code',
      method: 'POST',
    },

    // ──── Organization ICA municipal — CRUD parity twin ────
    {
      name: 'organization:taxes:ica:read',
      description: 'Leer tarifas/resoluciones ICA a nivel organización',
      path: '/api/organization/taxes/ica/rates',
      method: 'GET',
    },
    {
      name: 'organization:taxes:ica:report',
      description: 'Generar reporte ICA consolidado a nivel organización',
      path: '/api/organization/taxes/ica/report',
      method: 'GET',
    },

    // ──── Organization Accounts Receivable (Cartera CxC) — CRUD parity twin ────
    {
      name: 'organization:accounts_receivable:read',
      description: 'Leer cartera por cobrar consolidada a nivel organización',
      path: '/api/organization/accounts-receivable',
      method: 'GET',
    },
    {
      name: 'organization:accounts_receivable:payment',
      description: 'Registrar pagos de cartera por cobrar a nivel organización',
      path: '/api/organization/accounts-receivable/:id/payment',
      method: 'POST',
    },
    {
      name: 'organization:accounts_receivable:write_off',
      description: 'Castigar (write-off) cartera por cobrar a nivel organización',
      path: '/api/organization/accounts-receivable/:id/write-off',
      method: 'POST',
    },
    {
      // QUI-1113: registrar gestiones de cobro desde la organización.
      name: 'organization:accounts_receivable:collection',
      description: 'Registrar gestiones de cobro en cartera de la organización',
      path: '/api/organization/accounts-receivable/:id/collection-activities',
      method: 'POST',
    },

    // ──── Organization Accounts Payable (Cartera CxP) — CRUD parity twin ────
    {
      name: 'organization:accounts_payable:read',
      description: 'Leer cartera por pagar consolidada a nivel organización',
      path: '/api/organization/accounts-payable',
      method: 'GET',
    },
    {
      name: 'organization:accounts_payable:payment',
      description: 'Registrar pagos de cartera por pagar a nivel organización',
      path: '/api/organization/accounts-payable/:id/payment',
      method: 'POST',
    },
    {
      name: 'organization:accounts_payable:export',
      description: 'Exportar lote bancario de cartera por pagar a nivel organización',
      path: '/api/organization/accounts-payable/batch-export',
      method: 'POST',
    },
    {
      name: 'organization:accounts_payable:write_off',
      description: 'Castigar (write-off) cartera por pagar a nivel organización',
      path: '/api/organization/accounts-payable/:id/write-off',
      method: 'POST',
    },
    {
      name: 'organization:payroll:read',
      description: 'Leer nómina a nivel organización',
      path: '/api/organization/payroll',
      method: 'GET',
    },

    // F7b · T7.1b: nómina operada desde la organización (imita store:payroll:*).
    {
      name: 'organization:payroll:employees:read',
      description: 'Leer empleados de la organización',
      path: '/api/organization/payroll/employees',
      method: 'GET',
    },
    {
      name: 'organization:payroll:employees:create',
      description: 'Crear empleados desde la organización',
      path: '/api/organization/payroll/employees',
      method: 'POST',
    },
    {
      name: 'organization:payroll:employees:update',
      description: 'Actualizar empleados desde la organización',
      path: '/api/organization/payroll/employees',
      method: 'PATCH',
    },
    {
      name: 'organization:payroll:runs:read',
      description: 'Leer nóminas de la organización',
      path: '/api/organization/payroll/runs',
      method: 'GET',
    },
    {
      name: 'organization:payroll:runs:create',
      description: 'Crear nóminas desde la organización',
      path: '/api/organization/payroll/runs',
      method: 'POST',
    },
    {
      name: 'organization:payroll:runs:manage',
      description: 'Gestionar nóminas de la organización (calcular, aprobar, transmitir, pagar, cancelar)',
      path: '/api/organization/payroll/runs',
      method: 'PATCH',
    },
    {
      name: 'organization:payroll:novelties:read',
      description: 'Leer novedades de nómina de la organización',
      path: '/api/organization/payroll/novelties',
      method: 'GET',
    },
    {
      name: 'organization:payroll:novelties:create',
      description: 'Crear novedades de nómina desde la organización',
      path: '/api/organization/payroll/novelties',
      method: 'POST',
    },
    {
      name: 'organization:payroll:novelties:update',
      description: 'Actualizar novedades de nómina desde la organización',
      path: '/api/organization/payroll/novelties/:id',
      method: 'PATCH',
    },
    {
      name: 'organization:payroll:novelties:delete',
      description: 'Eliminar novedades de nómina desde la organización',
      path: '/api/organization/payroll/novelties/:id',
      method: 'DELETE',
    },
    {
      name: 'organization:payroll:settlements:read',
      description: 'Leer liquidaciones de contrato de la organización',
      path: '/api/organization/payroll/settlements',
      method: 'GET',
    },
    {
      name: 'organization:payroll:settlements:create',
      description: 'Crear liquidaciones de contrato desde la organización',
      path: '/api/organization/payroll/settlements',
      method: 'POST',
    },
    {
      name: 'organization:payroll:settlements:manage',
      description: 'Gestionar liquidaciones de contrato de la organización',
      path: '/api/organization/payroll/settlements',
      method: 'PATCH',
    },

    // ──── Organization Invoicing (DIAN) — fiscal wizard twin ────
    {
      name: 'organization:invoicing:dian:read',
      description: 'Leer configuraciones DIAN a nivel organización',
      path: '/api/organization/invoicing/dian-config',
      method: 'GET',
    },
    {
      name: 'organization:invoicing:dian:write',
      description:
        'Crear/actualizar/eliminar configuraciones DIAN a nivel organización',
      path: '/api/organization/invoicing/dian-config',
      method: 'POST',
    },

    // ──── Organization Taxes — fiscal wizard twin ────
    {
      name: 'organization:taxes:create',
      description: 'Crear categoría de impuesto a nivel organización',
      path: '/api/organization/taxes',
      method: 'POST',
    },
    {
      name: 'organization:taxes:read',
      description: 'Leer categorías de impuestos a nivel organización',
      path: '/api/organization/taxes',
      method: 'GET',
    },
    {
      name: 'organization:taxes:update',
      description: 'Actualizar categoría de impuesto a nivel organización',
      path: '/api/organization/taxes/:id',
      method: 'PATCH',
    },
    {
      name: 'organization:taxes:delete',
      description: 'Eliminar categoría de impuesto a nivel organización',
      path: '/api/organization/taxes/:id',
      method: 'DELETE',
    },

    // ──── Organization Accounting: Chart of Accounts — fiscal wizard twin ────
    {
      name: 'organization:accounting:chart_of_accounts:read',
      description: 'Leer plan de cuentas a nivel organización',
      path: '/api/organization/accounting/chart-of-accounts',
      method: 'GET',
    },
    {
      name: 'organization:accounting:chart_of_accounts:create',
      description: 'Crear cuentas en el plan de cuentas a nivel organización',
      path: '/api/organization/accounting/chart-of-accounts',
      method: 'POST',
    },
    {
      name: 'organization:accounting:chart_of_accounts:update',
      description:
        'Actualizar cuentas del plan de cuentas a nivel organización',
      path: '/api/organization/accounting/chart-of-accounts/:id',
      method: 'PATCH',
    },
    {
      name: 'organization:accounting:chart_of_accounts:delete',
      description: 'Eliminar cuentas del plan de cuentas a nivel organización',
      path: '/api/organization/accounting/chart-of-accounts/:id',
      method: 'DELETE',
    },

    // ──── Organization Accounting: Fiscal Periods — fiscal wizard twin ────
    {
      name: 'organization:accounting:fiscal_periods:read',
      description: 'Leer periodos fiscales a nivel organización',
      path: '/api/organization/accounting/fiscal-periods',
      method: 'GET',
    },
    {
      name: 'organization:accounting:fiscal_periods:create',
      description: 'Crear periodos fiscales a nivel organización',
      path: '/api/organization/accounting/fiscal-periods',
      method: 'POST',
    },
    {
      name: 'organization:accounting:fiscal_periods:update',
      description: 'Actualizar/cerrar periodos fiscales a nivel organización',
      path: '/api/organization/accounting/fiscal-periods/:id',
      method: 'PATCH',
    },
    {
      name: 'organization:accounting:fiscal_periods:delete',
      description: 'Eliminar periodos fiscales a nivel organización',
      path: '/api/organization/accounting/fiscal-periods/:id',
      method: 'DELETE',
    },

    // ──── Organization Accounting: Account Mappings — fiscal wizard twin ────
    {
      name: 'organization:accounting:account_mappings:read',
      description: 'Leer mapeos contables a nivel organización',
      path: '/api/organization/accounting/mappings',
      method: 'GET',
    },
    {
      name: 'organization:accounting:account_mappings:create',
      description: 'Crear mapeos contables a nivel organización',
      path: '/api/organization/accounting/mappings',
      method: 'POST',
    },
    {
      name: 'organization:accounting:account_mappings:update',
      description: 'Actualizar mapeos contables a nivel organización',
      path: '/api/organization/accounting/mappings/:id',
      method: 'PATCH',
    },

    // ──── Organization Accounting: Journal Entries — fiscal wizard twin ────
    {
      name: 'organization:accounting:journal_entries:read',
      description: 'Leer asientos contables a nivel organización',
      path: '/api/organization/accounting/journal-entries',
      method: 'GET',
    },
    {
      name: 'organization:accounting:journal_entries:create',
      description: 'Crear asientos contables a nivel organización',
      path: '/api/organization/accounting/journal-entries',
      method: 'POST',
    },
    {
      name: 'organization:accounting:journal_entries:update',
      description: 'Actualizar asientos contables a nivel organización',
      path: '/api/organization/accounting/journal-entries/:id',
      method: 'PATCH',
    },
    {
      name: 'organization:accounting:journal_entries:post',
      description:
        'Contabilizar/postear asientos contables a nivel organización',
      path: '/api/organization/accounting/journal-entries/:id/post',
      method: 'POST',
    },
    {
      name: 'organization:accounting:journal_entries:void',
      description: 'Anular/reversar asientos contables a nivel organización',
      path: '/api/organization/accounting/journal-entries/:id/void',
      method: 'POST',
    },
    {
      name: 'organization:accounting:journal_entries:delete',
      description: 'Eliminar asientos contables a nivel organización',
      path: '/api/organization/accounting/journal-entries/:id',
      method: 'DELETE',
    },

    // ──── Organization Accounting: presupuestos y activos fijos de la
    // organización (store_id null) — F1 r4 P1-1 ────
    {
      name: 'organization:accounting:fixed_assets:read',
      description: 'Leer activos fijos a nivel organización',
      path: '/api/organization/accounting/fixed-assets',
      method: 'GET',
    },
    {
      name: 'organization:accounting:fixed_assets:write',
      description:
        'Editar, dar de baja y enajenar activos fijos de la organización',
      path: '/api/organization/accounting/fixed-assets/:id',
      method: 'PATCH',
    },
    {
      name: 'organization:accounting:budgets:read',
      description: 'Leer presupuestos a nivel organización',
      path: '/api/organization/accounting/budgets',
      method: 'GET',
    },
    {
      name: 'organization:accounting:budgets:update',
      description:
        'Editar, aprobar, activar y cerrar presupuestos de la organización',
      path: '/api/organization/accounting/budgets/:id',
      method: 'PATCH',
    },
    {
      name: 'organization:accounting:budgets:delete',
      description: 'Eliminar presupuestos de la organización',
      path: '/api/organization/accounting/budgets/:id',
      method: 'DELETE',
    },

    // Fiscal Operations (Store)
    {
      name: 'store:fiscal:dashboard:read',
      description: 'Leer dashboard de operación fiscal de tienda',
      path: '/api/store/fiscal/overview',
      method: 'GET',
    },
    {
      name: 'store:fiscal:obligations:read',
      description: 'Leer obligaciones fiscales de tienda',
      path: '/api/store/fiscal/obligations',
      method: 'GET',
    },
    {
      name: 'store:fiscal:obligations:write',
      description: 'Gestionar obligaciones fiscales de tienda',
      path: '/api/store/fiscal/obligations/*',
      method: 'POST',
    },
    {
      name: 'store:fiscal:declarations:read',
      description: 'Leer borradores de declaraciones fiscales de tienda',
      path: '/api/store/fiscal/declarations',
      method: 'GET',
    },
    {
      name: 'store:fiscal:declarations:write',
      description: 'Gestionar borradores de declaraciones fiscales de tienda',
      path: '/api/store/fiscal/declarations/*',
      method: 'POST',
    },
    {
      name: 'store:fiscal:close:read',
      description: 'Leer cierres fiscales de tienda',
      path: '/api/store/fiscal/close-sessions',
      method: 'GET',
    },
    {
      name: 'store:fiscal:close:write',
      description: 'Gestionar cierres fiscales de tienda',
      path: '/api/store/fiscal/close-sessions/*',
      method: 'POST',
    },
    {
      name: 'store:fiscal:evidence:read',
      description: 'Leer evidencias fiscales de tienda',
      path: '/api/store/fiscal/evidence',
      method: 'GET',
    },
    {
      name: 'store:fiscal:history:read',
      description: 'Leer historial fiscal de tienda',
      path: '/api/store/fiscal/history',
      method: 'GET',
    },
    {
      name: 'store:fiscal:evidence:write',
      description: 'Adjuntar evidencias fiscales de tienda',
      path: '/api/store/fiscal/evidence',
      method: 'POST',
    },
    {
      name: 'store:fiscal:rules:read',
      description: 'Leer reglas fiscales efectivas de tienda',
      path: '/api/store/fiscal/rules',
      method: 'GET',
    },
    {
      name: 'store:fiscal:rules:write',
      description: 'Gestionar reglas fiscales de tienda',
      path: '/api/store/fiscal/rules',
      method: 'POST',
    },
    {
      name: 'store:fiscal:rules:manage',
      description:
        'Administrar reglas fiscales de tienda (crear/editar/activar/archivar)',
      path: '/api/store/fiscal/rules/*',
      method: 'POST',
    },

    // Fiscal Operations (Organization)
    {
      name: 'organization:fiscal:dashboard:read',
      description: 'Leer dashboard de operación fiscal de organización',
      path: '/api/organization/fiscal/overview',
      method: 'GET',
    },
    {
      name: 'organization:fiscal:obligations:read',
      description: 'Leer obligaciones fiscales de organización',
      path: '/api/organization/fiscal/obligations',
      method: 'GET',
    },
    {
      name: 'organization:fiscal:obligations:write',
      description: 'Gestionar obligaciones fiscales de organización',
      path: '/api/organization/fiscal/obligations/*',
      method: 'POST',
    },
    {
      name: 'organization:fiscal:declarations:read',
      description: 'Leer borradores de declaraciones fiscales de organización',
      path: '/api/organization/fiscal/declarations',
      method: 'GET',
    },
    {
      name: 'organization:fiscal:declarations:write',
      description:
        'Gestionar borradores de declaraciones fiscales de organización',
      path: '/api/organization/fiscal/declarations/*',
      method: 'POST',
    },
    {
      name: 'organization:fiscal:close:read',
      description: 'Leer cierres fiscales de organización',
      path: '/api/organization/fiscal/close-sessions',
      method: 'GET',
    },
    {
      name: 'organization:fiscal:close:write',
      description: 'Gestionar cierres fiscales de organización',
      path: '/api/organization/fiscal/close-sessions/*',
      method: 'POST',
    },
    {
      name: 'organization:fiscal:evidence:read',
      description: 'Leer evidencias fiscales de organización',
      path: '/api/organization/fiscal/evidence',
      method: 'GET',
    },
    {
      name: 'organization:fiscal:history:read',
      description: 'Leer historial fiscal de organización',
      path: '/api/organization/fiscal/history',
      method: 'GET',
    },
    {
      name: 'organization:fiscal:evidence:write',
      description: 'Adjuntar evidencias fiscales de organización',
      path: '/api/organization/fiscal/evidence',
      method: 'POST',
    },
    {
      name: 'organization:fiscal:rules:read',
      description: 'Leer reglas fiscales efectivas de organización',
      path: '/api/organization/fiscal/rules',
      method: 'GET',
    },
    {
      name: 'organization:fiscal:rules:write',
      description: 'Gestionar reglas fiscales de organización',
      path: '/api/organization/fiscal/rules',
      method: 'POST',
    },
    {
      name: 'organization:fiscal:rules:manage',
      description:
        'Administrar reglas fiscales de organización (crear/editar/activar/archivar)',
      path: '/api/organization/fiscal/rules/*',
      method: 'POST',
    },

    // Gestión de usuarios de tienda (store/users — solo owner/admin)
    {
      name: 'store:users:read',
      description: 'Leer usuarios de tienda (listado, detalle y estadísticas)',
      path: '/api/store/users',
      method: 'GET',
    },
    {
      name: 'store:users:create',
      description: 'Crear usuario de tienda',
      path: '/api/store/users/management',
      method: 'POST',
    },
    {
      name: 'store:users:update',
      description:
        'Actualizar usuario de tienda (datos, roles, panel_ui, activar/desactivar, restablecer contraseña)',
      path: '/api/store/users/management',
      method: 'PATCH',
    },
    // QUI-1228: Configuración → Seguridad (store/security — solo owner/admin)
    {
      name: 'store:security:read',
      description:
        'Ver sesiones, intentos de acceso y auditoría de la tienda',
      path: '/api/store/security/*',
      method: 'GET',
    },
    {
      name: 'store:security:sessions:close',
      description: 'Cerrar sesiones del personal de la tienda',
      path: '/api/store/security/sessions/*',
      method: 'DELETE',
    },
    // QUI-1375: Asistencia. Ver lo propio es de todo el personal; lo demás,
    // de owner/admin.
    {
      name: 'store:attendance:self',
      description:
        'Ver mis propias asistencias',
      path: '/api/store/attendance/me/records',
      method: 'GET',
    },
    {
      name: 'store:attendance:read',
      description:
        'Ver el reporte de asistencia, quién está ahora y descargarlo',
      path: '/api/store/attendance/records',
      method: 'GET',
    },
    {
      name: 'store:attendance:correct',
      description:
        'Corregir entradas y salidas del personal con motivo',
      path: '/api/store/attendance/corrections',
      method: 'POST',
    },
    {
      name: 'store:attendance:configure',
      description:
        'Configurar la asistencia y excluir personas',
      path: '/api/store/attendance/settings',
      method: 'PUT',
    },

    // PQR (Peticiones, Quejas, Reclamos) — canal público/privado
    {
      name: 'store:support:pqr:read',
      description: 'Leer y listar PQRs en el panel de tienda',
      path: '/api/store/support/pqr',
      method: 'GET',
    },
    {
      name: 'store:support:pqr:update',
      description: 'Actualizar campos de un PQR (prioridad, asignado, tags)',
      path: '/api/store/support/pqr/:id',
      method: 'PATCH',
    },
    {
      name: 'store:support:pqr:status',
      description:
        'Cambiar estado de un PQR (RESOLVED/CLOSED dispara email al solicitante)',
      path: '/api/store/support/pqr/:id/status',
      method: 'PATCH',
    },
    {
      name: 'store:support:pqr:assign',
      description: 'Asignar un PQR a un usuario',
      path: '/api/store/support/pqr/:id/assign',
      method: 'PATCH',
    },
    {
      name: 'store:support:pqr:comment',
      description:
        'Agregar comentarios a un PQR (internos o públicos; los públicos notifican al solicitante)',
      path: '/api/store/support/pqr/:id/comments',
      method: 'POST',
    },

    // CRM Landing (QUI-719) — módulo hijo de Clientes
    {
      name: 'store:crm:read',
      description: 'Ver el módulo CRM y su landing (draft, publicado, estado)',
      path: '/api/store/crm/landing',
      method: 'GET',
    },
    {
      name: 'store:crm:manage',
      description:
        'Administrar el módulo CRM: activar/desactivar, guardar draft y publicar la landing',
      path: '/api/store/crm/landing',
      method: 'PUT',
    },

    // Apps — catálogo de aplicaciones web por tienda (odd/tasks/apps-module.md)
    {
      name: 'store:apps:read',
      description: 'Ver el catálogo de Apps de la tienda con su estado y dominio',
      path: '/api/store/apps',
      method: 'GET',
    },
    {
      name: 'store:apps:manage',
      description: 'Activar y desactivar las Apps de la tienda',
      path: '/api/store/apps/:kind/activate',
      method: 'POST',
    },

    // Flujos (odd/tasks/flujos-documental.md, S3). Roles por defecto:
    // owner/admin todo; manager lee/inicia/atiende; supervisor, employee y
    // cashier inician y atienden.
    {
      name: 'store:workflows:read',
      description: 'Ver flujos, solicitudes y tablero',
      path: '/api/store/workflows',
      method: 'GET',
    },
    {
      name: 'store:workflows:design',
      description: 'Crear y editar borradores de flujos, publicar, archivar, importar y exportar',
      path: '/api/store/workflows',
      method: 'POST',
    },
    {
      name: 'store:workflows:start',
      description: 'Crear solicitudes en los flujos habilitados para su rol',
      path: '/api/store/workflows/instances',
      method: 'POST',
    },
    {
      name: 'store:workflows:task',
      description: 'Atender las tareas asignadas a la persona, su rol o su grupo',
      path: '/api/store/workflows/tasks/:id/complete',
      method: 'POST',
    },
    {
      name: 'store:workflows:manage',
      description: 'Forzar transiciones, reasignar y cancelar solicitudes',
      path: '/api/store/workflows/instances/:id/transition',
      method: 'POST',
    },
    {
      name: 'store:integrations:api_keys',
      description: 'Crear, listar y revocar las API keys de la tienda',
      path: '/api/store/integrations/api-keys',
      method: 'POST',
    },
    // QUI-1385: conectar una IA externa (solo owner/admin por ahora).
    {
      name: 'store:integrations:mcp',
      description:
        'Conectar una inteligencia artificial con los permisos propios',
      path: '/api/store/integrations/mcp/connections',
      method: 'GET',
    },
    {
      name: 'store:integrations:mcp:manage',
      description:
        'Encender la conexión con inteligencias artificiales y desconectar las de todo el personal',
      path: '/api/store/integrations/mcp/settings',
      method: 'PUT',
    },
    {
      name: 'store:work_groups:manage',
      description: 'Administrar grupos de trabajo y sus miembros',
      path: '/api/store/work-groups',
      method: 'POST',
    },
    // Documental D1 (odd/tasks/flujos-documental.md, S5): expedientes y
    // descarga de documentos. owner/admin/manager; el resto accede solo como
    // participante de la solicitud (regla de visibilidad de Flujos).
    {
      name: 'store:documents:read',
      description: 'Ver expedientes y descargar los documentos de la tienda',
      path: '/api/store/documents',
      method: 'GET',
    },
    // Payment requests — página de pago (anticipos, transferencias). owner/admin/manager
    // los heredan por el prefijo `store:`.
    {
      name: 'store:payment_requests:read',
      description: 'Ver las solicitudes de pago y sus comprobantes de transferencia',
      path: '/api/store/payment-requests',
      method: 'GET',
    },
    {
      name: 'store:payment_requests:manage',
      description: 'Confirmar o rechazar transferencias y cancelar solicitudes de pago',
      path: '/api/store/payment-requests/:id/confirm',
      method: 'POST',
    },
    // QUI-1197 — módulo Pagos (listado unificado, validación y asistente).
    // No dependen de `store:settings:*`. owner/admin/manager los heredan por
    // el prefijo `store:`; la migración 20270303100000_payment_validation_assistant los otorga en bases
    // existentes. Nombres distintos de `store:payments:read|process` a
    // propósito: el seed filtra supervisor/cajero con `includes()` de esos.
    {
      name: 'store:payments:view',
      description:
        'Ver el módulo Pagos: listado unificado, detalle, cola por validar y bandeja de avisos del banco',
      path: '/api/store/payment-center',
      method: 'GET',
    },
    {
      name: 'store:payments:validate',
      description:
        'Validar o rechazar pagos recibidos, enlazar avisos del banco y configurar el asistente de validación',
      path: '/api/store/payment-center',
      method: 'POST',
    },
    // QUI-1462: preguntar si entró un pago no permite validarlo.
    {
      name: 'store:payments:check',
      description: 'Preguntar si un pago ya entró al banco, sin poder validarlo',
      path: '/api/store/payment-checks',
      method: 'POST',
    },
    // Vendix Platform · enlace prospecto CRM ↔ organización cliente
    // (odd/tasks/vendix-platform-crm-enlace.md). Prefijo `platform:` = permiso
    // de SISTEMA (`isPlatformPermission` abajo): ninguna organización puede
    // asignarlo (ORG_PERM_001) y owner/admin/manager lo excluyen. Solo lo
    // portan super_admin y el rol "Comercial Vendix" de la org plataforma
    // (`platform-crm-role.seed.ts` y la migración 20261204090000).
    {
      name: 'platform:crm_link:manage',
      description:
        'Vendix Platform: enlazar y desenlazar prospectos del CRM con organizaciones cliente',
      path: '/api/store/platform-crm/customers/:customerId/link',
      method: 'POST',
    },
    {
      name: 'platform:crm_link:read',
      description:
        'Vendix Platform: ver la cuenta Vendix enlazada a un prospecto del CRM',
      path: '/api/store/platform-crm/customers/:customerId/link',
      method: 'GET',
    },
  ];

  // Create-only seed: never delete existing permission rows.
  // Any conflicting (path, method) on insert raises P2002 and is skipped below.

  // Create-only: never overwrite an existing permission's path/method/description.
  let permissionsCreated = 0;
  let permissionsSkipped = 0;
  for (const permission of permissions) {
    try {
      const existing = await client.permissions.findUnique({
        where: { name: permission.name },
        select: { id: true },
      });
      if (existing) {
        permissionsSkipped++;
        continue;
      }
      const isSystemPermission =
        permission.name.includes('super_admin') ||
        isSuperadminPermission(permission.name) ||
        isPlatformPermission(permission.name) ||
        permission.name.startsWith('system.') ||
        permission.name.startsWith('security.') ||
        permission.name.startsWith('rate.limiting.');
      await client.permissions.create({
        data: {
          name: permission.name,
          description: permission.description,
          path: permission.path,
          method: permission.method as any,
          is_system_permission: isSystemPermission,
        } as any,
      });
      permissionsCreated++;
    } catch (e: any) {
      // Skip unique constraint violations on (path, method) — another row
      // with the same (path, method) already exists under a different name.
      if (e?.code === 'P2002') {
        permissionsSkipped++;
      } else {
        throw e;
      }
    }
  }
  if (permissionsSkipped > 0) {
    console.log(
      `   ⏭  Skipped ${permissionsSkipped} permissions (already exist — preserved)`,
    );
  }

  // is_system_permission flag is set at create-time (additive-only seed).
  // Rows created before QUI-771 got `superadmin:*` with the flag in false; the
  // migration `20270225090000_superadmin_permissions_system_flag` fixes them.

  // Create roles
  // QUI-473: roles are unique per (organization_id, name) with NULLS NOT
  // DISTINCT (PostgreSQL 15+). System roles live at organization_id = null.
  // Prisma's generated `organization_id_name` compound selector types
  // `organization_id` as `number` (not `number | null`), so the standard
  // `upsert({ where: { organization_id_name: { organization_id: null, ... } } })`
  // is a TypeScript error. We use an idempotent findFirst+create helper
  // instead — safe because the DB-level NULLS NOT DISTINCT unique now
  // prevents two `null + same name` rows from coexisting.
  const findOrCreateSystemRole = async (
    name: string,
    description: string,
  ): Promise<{ id: number; name: string; description: string | null }> => {
    const existing = await client.roles.findFirst({
      where: { name, organization_id: null },
    });
    if (existing) {
      return existing as {
        id: number;
        name: string;
        description: string | null;
      };
    }
    return (await client.roles.create({
      data: {
        name,
        description,
        is_system_role: true,
        organization_id: null as any,
      },
    })) as { id: number; name: string; description: string | null };
  };

  const superAdminRole = await findOrCreateSystemRole(
    'super_admin',
    'Super Administrador del sistema',
  );

  const ownerRole = await findOrCreateSystemRole(
    'owner',
    'Propietario de la organización',
  );

  const adminRole = await findOrCreateSystemRole(
    'admin',
    'Administrador de la organización',
  );

  const fiscalSupervisorRole = await findOrCreateSystemRole(
    'fiscal_supervisor',
    'Supervisor fiscal de la organización',
  );

  // C5 (Parte C) — Contador: rol global aparte de fiscal_supervisor.
  const accountantRole = await findOrCreateSystemRole(
    'accountant',
    'Contador: contabilidad, impuestos, retenciones, exógena, declaraciones y cierre del mes',
  );

  const managerRole = await findOrCreateSystemRole(
    'manager',
    'Gerente de tienda',
  );

  const supervisorRole = await findOrCreateSystemRole(
    'supervisor',
    'Supervisor de tienda',
  );

  const employeeRole = await findOrCreateSystemRole(
    'employee',
    'Empleado de tienda',
  );

  const customerRole = await findOrCreateSystemRole(
    'customer',
    'Cliente de la tienda',
  );

  const cashierRole = await findOrCreateSystemRole(
    'cashier',
    'Cajero de tienda',
  );

  const carrierRole = await findOrCreateSystemRole(
    'carrier',
    'Repartidor',
  );

  // QUI-730b — roles de operación restaurante. Renombrados a inglés
  // (mesero→waiter, cocina→kitchen) por requisito del dueño del proyecto.
  // Lista EXPLÍCITA de permisos en el bloque de sync de abajo (ADR-2),
  // nunca derivada de `cashierPermissions` (que no contiene ninguna clave
  // tables/table_sessions/kitchen_fire — ver A.1).
  const waiterRole = await findOrCreateSystemRole(
    'waiter',
    'Mesero de tienda (restaurante): sirve mesas, dispara pedidos a cocina y cobra',
  );

  const kitchenRole = await findOrCreateSystemRole(
    'kitchen',
    'Cocina (restaurante): prepara y marca tickets, sin datos de dinero',
  );

  // H0.5 — roles base de hotelería. Nombres internos en inglés, como
  // waiter/kitchen; la UI los muestra como Recepcionista y Camarera.
  const receptionistRole = await findOrCreateSystemRole(
    RECEPTIONIST_ROLE,
    'Recepcionista (hotel): reservas, check-in/out y cuenta del huésped',
  );

  const housekeeperRole = await findOrCreateSystemRole(
    HOUSEKEEPER_ROLE,
    'Camarera (hotel): estado de limpieza de las habitaciones, sin datos de dinero',
  );

  // Manufactura (MVP) — roles de planta. Nombres internos en snake_case como
  // waiter/kitchen/housekeeper (el panel los resuelve en minúsculas); la UI los
  // muestra como Jefe de planta, Planeador y Operario de producción.
  const plantManagerRole = await findOrCreateSystemRole(
    'plant_manager',
    'Jefe de planta (manufactura): fórmulas, órdenes de producción y configuración de planta',
  );
  const productionPlannerRole = await findOrCreateSystemRole(
    'production_planner',
    'Planeador (manufactura): planea fórmulas y órdenes de producción',
  );
  const productionOperatorRole = await findOrCreateSystemRole(
    'production_operator',
    'Operario de producción (manufactura): consulta fórmulas y ejecuta órdenes',
  );

  // Create-only seed: system roles are inserted with organization_id=null on
  // their initial upsert; existing roles are never mutated by this seed.

  const rolesCreated = 18;

  // Assign permissions to roles
  const allPermissions = await client.permissions.findMany();
  let assignmentsCreated = 0;

  // Assign all permissions to super_admin
  const superAdminSync = await syncRolePermissions(
    client,
    superAdminRole.id,
    allPermissions.map((p) => p.id),
    'super_admin',
  );
  assignmentsCreated += superAdminSync.added;

  // Assign permissions to owner (full control of their organization)
  //
  // QUI-72: administrar el catálogo GLOBAL de roles de plataforma y los
  // usuarios de cualquier tenant es exclusivo de super_admin — un owner sólo
  // manda dentro de su organización.
  // Ojo: el filtro histórico `!p.name.includes('super_admin')` NO excluye el
  // prefijo `superadmin:` (va sin guion bajo), por eso hace falta esta
  // exclusión explícita.
  //
  // QUI-600-ext: ningún rol fuera de super_admin debe portar `superadmin:*`.
  // Es la contención semántica del modelo: la superficie de plataforma es
  // exclusiva de super_admin. Se añade `!p.name.startsWith('superadmin:')`
  // (catch-all del prefijo de plataforma) y se conservan las exclusiones
  // puntuales `superadmin:roles:` / `superadmin:users:` por redundancia
  // explícita en código.
  const ownerPermissions = allPermissions.filter(
    (p) =>
      !p.name.includes('super_admin') &&
      !p.name.startsWith('superadmin:') &&
      !p.name.startsWith('superadmin:roles:') &&
      !p.name.startsWith('superadmin:users:') &&
      !isPlatformPermission(p.name) &&
      !p.name.includes('system.test') &&
      !p.name.includes('users.impersonate'),
  );

  const ownerSync = await syncRolePermissions(
    client,
    ownerRole.id,
    ownerPermissions.map((p) => p.id),
    'owner',
  );
  assignmentsCreated += ownerSync.added;

  // QUI-600-ext: revocar explícitamente cualquier `superadmin:*` que owner
  // arrastrara por la cláusula permisiva histórica. syncRolePermissions es
  // additive-only (no revoca), así que la revocación se hace aquí de forma
  // re-run segura: deleteMany sobre el conjunto que ya no pertenece al set
  // canónico de owner. En la segunda corrida no encuentra filas -> no-op.
  const ownerLeakedSuperadminIds = allPermissions
    .filter((p) => p.name.startsWith('superadmin:'))
    .map((p) => p.id);
  if (ownerLeakedSuperadminIds.length > 0) {
    const revokeOwner = await client.role_permissions.deleteMany({
      where: {
        role_id: ownerRole.id,
        permission_id: { in: ownerLeakedSuperadminIds },
      },
    });
    if (revokeOwner.count > 0) {
      console.log(
        `   🗑️  Revoked ${revokeOwner.count} superadmin:* from owner (QUI-600-ext)`,
      );
    }
  }

  // Assign permissions to admin (paridad operativa con owner — sin superadmin:*)
  //
  // QUI-600-ext: admin es el rol paralelo a owner pero, como cualquier rol
  // fuera de super_admin, NO debe portar permisos `superadmin:*`. Por eso se
  // restaura un filtro restrictivo propio (mismo set que owner post-filtro
  // actual) en lugar de heredar literalmente los 43 superadmin:* vía map().
  // admin ≡ owner en su superficie útil operativa; la contención semántica del
  // prefijo `superadmin:` se aplica uniformemente.
  const adminPermissions = allPermissions.filter(
    (p) =>
      !p.name.includes('super_admin') &&
      !p.name.startsWith('superadmin:') &&
      !p.name.startsWith('superadmin:roles:') &&
      !p.name.startsWith('superadmin:users:') &&
      !isPlatformPermission(p.name) &&
      !p.name.includes('system.test') &&
      !p.name.includes('users.impersonate') &&
      !OWNER_OR_ACCOUNTANT_ONLY.includes(p.name) &&
      // Importador (D21, R21-1): eliminar el archivo original no se puede
      // deshacer; solo el dueño.
      p.name !== IMPORT_PERMISSIONS.archive_delete,
  );
  const adminSync = await syncRolePermissions(
    client,
    adminRole.id,
    adminPermissions.map((p) => p.id),
    'admin (paridad owner sin superadmin:*)',
  );
  assignmentsCreated += adminSync.added;

  // QUI-600-ext: revocar explícitamente cualquier `superadmin:*` que admin
  // arrastrara por la paridad anterior con owner. Mismo patrón idempotente
  // que owner y manager: deleteMany sobre el prefijo no canónico, no-op en
  // re-runs.
  const adminLeakedSuperadminIds = allPermissions
    .filter((p) => p.name.startsWith('superadmin:'))
    .map((p) => p.id);
  if (adminLeakedSuperadminIds.length > 0) {
    const revokeAdmin = await client.role_permissions.deleteMany({
      where: {
        role_id: adminRole.id,
        permission_id: { in: adminLeakedSuperadminIds },
      },
    });
    if (revokeAdmin.count > 0) {
      console.log(
        `   🗑️  Revoked ${revokeAdmin.count} superadmin:* from admin (QUI-600-ext)`,
      );
    }
  }

  const fiscalSupervisorPermissions = allPermissions.filter(
    (p) =>
      p.name === 'organization:invoicing:read' ||
      p.name === 'organization:invoicing:resolutions:read' ||
      p.name === 'organization:invoicing:received:read' ||
      p.name === 'organization:fiscal:supervise' ||
      p.name === 'organization:fiscal:dashboard:read' ||
      p.name === 'organization:fiscal:obligations:read' ||
      p.name === 'organization:fiscal:declarations:read' ||
      p.name === 'organization:fiscal:close:read' ||
      p.name === 'organization:fiscal:evidence:read' ||
      p.name === 'organization:fiscal:history:read' ||
      p.name === 'organization:fiscal:rules:read' ||
      p.name === 'store:fiscal:dashboard:read' ||
      p.name === 'store:fiscal:obligations:read' ||
      p.name === 'store:fiscal:declarations:read' ||
      p.name === 'store:fiscal:close:read' ||
      p.name === 'store:fiscal:evidence:read' ||
      p.name === 'store:fiscal:history:read' ||
      p.name === 'store:fiscal:rules:read' ||
      p.name === 'invoicing:received:read' ||
      p.name === 'organization:withholding:read' ||
      p.name === 'organization:payroll:read' ||
      p.name === 'organization:payroll:settings:read' ||
      p.name === 'organization:payroll:reports:read' ||
      // permisos-roles F2 (12-dic-2026): su panel por defecto
      // (role-panel-defaults.util.ts) muestra facturación, contabilidad,
      // cartera, retenciones, exógena, ICA y nómina, pero el rol no podía
      // leer ninguna: cada pantalla respondía 403. Solo `:read` sin
      // escrituras de dinero ni fiscales. Sí descarga el PDF de una factura
      // (genera y guarda el PDF la primera vez; no altera numeración, estado
      // DIAN ni valores); detalle en FISCAL_SUPERVISOR_READ_GAPS_F2. Nómina por
      // persona, retenciones de la tienda (Formulario 220), reportes contables
      // con la bitácora de Vex, exógena, consolidación y Cartera de
      // organización quedan «Para decidir».
      FISCAL_SUPERVISOR_READ_GAPS_F2.includes(p.name) ||
      // Importador universal (u3-12, §5.5): saldos iniciales de cartera.
      OPENING_PORTFOLIO_PERMISSIONS.includes(p.name) ||
      p.name === ATTENDANCE_SELF,
  );

  const fiscalSupervisorSync = await syncRolePermissions(
    client,
    fiscalSupervisorRole.id,
    fiscalSupervisorPermissions.map((p) => p.id),
    'fiscal_supervisor',
  );
  assignmentsCreated += fiscalSupervisorSync.added;

  // C5 (Parte C) — Contador: lista literal ACCOUNTANT_PERMISSIONS.
  const accountantSync = await syncRolePermissions(
    client,
    accountantRole.id,
    allPermissions
      .filter((p) => ACCOUNTANT_PERMISSIONS.includes(p.name))
      .map((p) => p.id),
    'accountant',
  );
  assignmentsCreated += accountantSync.added;

  // Assign permissions to manager (full store management)
  //
  // STORE_ADMIN owns the per-store inventory write surface, but org-native
  // inventory writes (locations / suppliers / adjustments / transfers full
  // lifecycle / transactions ledger) belong exclusively to ORG_ADMIN — see
  // Plan P2 ROUND 2 §6.3.2. Suppliers in particular are migrating: STORE
  // keeps READ access and loses create/update/delete on the
  // `store:inventory:suppliers:*` surface (the canonical write API now
  // lives at /api/organization/inventory/suppliers).
  const managerPermissions = allPermissions.filter(
    (p) =>
      // Vendix Platform: `platform:*` nunca sale de super_admin y "Comercial Vendix".
      !isPlatformPermission(p.name) &&
      // Manager loses store-side supplier writes — those move to ORG_ADMIN.
      !(
        p.name === 'store:inventory:suppliers:create' ||
        p.name === 'store:inventory:suppliers:update' ||
        p.name === 'store:inventory:suppliers:delete'
      ) &&
      // Gestión de usuarios de tienda (incl. su panel_ui) es exclusiva de
      // owner/admin por decisión de negocio: manager NO administra usuarios.
      !p.name.startsWith('store:users:') &&
      // QUI-1228: sesiones y auditoría del personal siguen la misma regla.
      !p.name.startsWith('store:security:') &&
      // QUI-1375: reporte, correcciones y configuración de asistencia, igual.
      (p.name === ATTENDANCE_SELF ||
        !p.name.startsWith('store:attendance:')) &&
      // QUI-1284: corregir el vendedor sigue a la gestión de usuarios.
      p.name !== 'store:orders:seller:update' &&
      // QUI-1330 (P11): reabrir lo conciliado es del dueño, el administrador o el contador.
      p.name !== 'store:accounting:bank_reconciliation:reopen' &&
      // Importador (u3-12): crear deuda sin una venta ni una compra detrás es
      // del dueño, el administrador o el supervisor fiscal.
      !OPENING_PORTFOLIO_PERMISSIONS.includes(p.name) &&
      // T37.5 y T37.7: impuestos en lista y ajustes, solo dueño o contador.
      !OWNER_OR_ACCOUNTANT_ONLY.includes(p.name) &&
      // Campañas masivas gastan dinero (SMS/WhatsApp): solo owner/admin
      // (PLAN-CRM §4.1).
      p.name !== 'store:crm_campaigns:send' &&
      // QUI-1015: ajustar la retención del anticipo cambia dinero: owner/admin.
      p.name !== 'store:scheduled_orders:override_retention' &&
      // Flujos: el gerente lee, inicia y atiende; diseñar, forzar/cancelar y
      // administrar grupos queda para owner/admin (odd flujos-ai-business §5.5).
      p.name !== 'store:workflows:design' &&
      p.name !== 'store:workflows:manage' &&
      p.name !== 'store:work_groups:manage' &&
      // API keys: credenciales de integración, solo owner/admin (§5.5).
      p.name !== 'store:integrations:api_keys' &&
      // Importador (D21): el archivo original trae la base completa del sistema
      // anterior (datos personales); el gerente no lo consulta, no lo descarga
      // ni lo elimina.
      p.name !== IMPORT_PERMISSIONS.archive_read &&
      p.name !== IMPORT_PERMISSIONS.archive_delete &&
      // QUI-1530: la papelera elimina para siempre: owner/admin.
      !p.name.startsWith('store:trash:') &&
      p.name !== IMPORT_PERMISSIONS.archive_export &&
      // QUI-1385: conectar una IA externa saca datos de la tienda: owner/admin.
      !p.name.startsWith('store:integrations:mcp') &&
      // Documentos recibidos en el espacio de organización requieren un rol
      // ORG_ADMIN; el gerente conserva únicamente los tres permisos de tienda.
      !p.name.startsWith('organization:invoicing:received:') &&
      !p.name.startsWith('invoicing:received:connections:') &&
      !p.name.startsWith('organization:invoicing:received:connections:') &&
      !p.name.startsWith('invoicing:received:events:') &&
      // Las asignaciones modifican historial comercial; quedan solo para owner/admin.
      !p.name.startsWith('invoicing:received:match:') &&
      !p.name.startsWith('organization:invoicing:received:match:') &&
      // QUI-600 paso 6: la superficie `superadmin:*` pertenece al nivel
      // plataforma y manager nunca debe portarla. La exclusión se hace en el
      // catch-all de abajo con `startsWith('superadmin:')`, que sustituye los
      // parches puntuales `superadmin:roles:` / `superadmin:users:` y cubre
      // todo el prefijo.
      (p.name.startsWith('store:') ||
        p.name === 'invoicing:received:read' ||
        p.name === 'invoicing:received:import' ||
        p.name === 'invoicing:received:review' ||
        // QUI-567: STORE_ADMIN es el consumidor principal del módulo de
        // edición masiva. Ya lo recoge el `startsWith('store:')` de arriba; se
        // lista explícito para documentar la decisión de negocio y para que la
        // asignación sobreviva cualquier futuro estrechamiento de ese filtro.
        p.name === 'store:products:bulk_update' ||
        p.name.startsWith('exogenous:') ||
        p.name.startsWith('payroll:') ||
        p.name.startsWith('taxes:') ||
        p.name.startsWith('withholding:') ||
        p.name.includes('organization:users:read') ||
        p.name.includes('organization:users:search') ||
        p.name.includes('organization:stores:read') ||
        p.name.includes('organization:stores:settings') ||
        p.name.includes('organization:addresses:read') ||
        p.name.includes('audit.logs') ||
        p.name.includes('email.read') ||
        p.name.includes('email.send') ||
        p.name.includes('auth.login') ||
        p.name.includes('auth.logout') ||
        p.name.includes('auth.profile') ||
        p.name.includes('health.check') ||
        (!p.name.includes('super_admin') &&
          // QUI-600 paso 6: cortar el leak del prefijo `superadmin:` (colon)
          // que `includes('super_admin')` no alcanzaba. Sustituye los parches
          // puntuales `superadmin:roles:` / `superadmin:users:` y cubre todo
          // el prefijo de plataforma.
          !p.name.startsWith('superadmin:') &&
          !p.name.includes('organization:roles:') &&
          !p.name.includes('organization:permissions:') &&
          !p.name.includes('organization:organizations:') &&
          !p.name.includes('organization:domains:') &&
          // org-native inventory writes belong to ORG_ADMIN only.
          !p.name.startsWith('organization:inventory:') &&
          !p.name.includes('security.') &&
          !p.name.includes('rate.limiting.'))),
  );

  // Sync STORE_ADMIN (manager) using the canonical helper. This both inserts
  // the missing assignments and revokes obsolete ones in a single idempotent
  // pass — for example, supplier writes that moved to ORG_ADMIN, or any new
  // `organization:inventory:*` rows we never want manager to inherit.
  const managerSync = await syncRolePermissions(
    client,
    managerRole.id,
    managerPermissions.map((p) => p.id),
    'STORE_ADMIN (manager)',
  );
  assignmentsCreated += managerSync.added;

  // QUI-600 paso 6: revocar explícitamente los 43 permisos `superadmin:*` que
  // manager arrastraba por la cláusula permisiva histórica. syncRolePermissions
  // es additive-only (no revoca), así que la revocación se hace aquí de forma
  // re-run segura: deleteMany sobre el conjunto que ya no pertenece al set
  // canónico de manager. En la segunda corrida no encuentra filas -> no-op.
  const leakedSuperadminPermissionIds = allPermissions
    .filter((p) => p.name.startsWith('superadmin:'))
    .map((p) => p.id);
  if (leakedSuperadminPermissionIds.length > 0) {
    const revokeResult = await client.role_permissions.deleteMany({
      where: {
        role_id: managerRole.id,
        permission_id: { in: leakedSuperadminPermissionIds },
      },
    });
    if (revokeResult.count > 0) {
      console.log(
        `   🗑️  Revoked ${revokeResult.count} superadmin:* from STORE_ADMIN (manager) (QUI-600)`,
      );
    }
  }

  // Assign basic permissions to supervisor
  const supervisorPermissions = allPermissions.filter(
    (p) =>
      p.name === 'store:workflows:start' ||
      p.name === 'store:workflows:task' ||
      // Hotfix pos-direccion-cliente (Rafael, 12-dic-2026 23:43): el
      // supervisor también puede poner a mano el precio del envío.
      p.name === 'store:pos:shipping_price_override' ||
      // QUI-1284: corregir el vendedor es de quien administra usuarios.
      (p.name.includes('store:orders:') &&
        p.name !== 'store:orders:seller:update') ||
      p.name.includes('store:payments:read') ||
      (p.name.startsWith('store:inventory:') && p.name.includes(':read')) ||
      p.name.includes('store:coupons:read') ||
      p.name.includes('store:coupons:validate') ||
      p.name.includes('store:products:read') ||
      p.name.includes('store:categories:read') ||
      p.name.includes('store:brands:read') ||
      p.name.includes('organization:users:read') ||
      p.name.includes('organization:stores:read') ||
      p.name.includes('organization:addresses:read') ||
      p.name.includes('store:addresses:read') ||
      p.name.includes('store:taxes:read') ||
      p.name.includes('store:cash_registers:read') ||
      p.name.includes('store:cash_registers:reports') ||
      p.name.includes('store:reservations:create') ||
      p.name.includes('store:reservations:read') ||
      p.name.includes('store:reservations:read:one') ||
      p.name.includes('store:reservations:update') ||
      p.name.includes('store:reservations:send_confirmation') ||
      p.name.includes('store:reservations:queue:read') ||
      p.name.includes('store:dispatch_notes:create') ||
      p.name.includes('store:dispatch_notes:read') ||
      p.name.includes('store:dispatch_notes:read:one') ||
      p.name.includes('store:dispatch_notes:update') ||
      p.name.includes('store:dispatch_notes:delete') ||
      p.name.includes('store:dispatch_notes:confirm') ||
      p.name.includes('store:dispatch_notes:deliver') ||
      p.name.includes('store:dispatch_notes:void') ||
      p.name.includes('store:dispatch_notes:invoice') ||
      p.name.includes('store:dispatch_notes:print') ||
      p.name.includes('store:reviews:read') ||
      p.name.includes('store:reviews:moderate') ||
      p.name === 'store:payroll:advances:read' ||
      p.name === 'store:payroll:novelties:read' ||
      // Permisos de lectura para nuevos dominios
      p.name === 'exogenous:read' ||
      p.name === 'payroll:read' ||
      p.name === 'taxes:ica:read' ||
      p.name === 'withholding:read' ||
      p.name === 'store:accounting:bank_reconciliation:read' ||
      p.name === 'store:accounting:budgets:read' ||
      p.name === 'store:accounting:consolidation:read' ||
      p.name === 'store:accounting:fixed_assets:read' ||
      p.name.includes('store:data_collection:') ||
      p.name.includes('store:metadata:read') ||
      p.name.includes('store:customers:history:read') ||
      p.name.includes('store:email_templates:read') ||
      p.name.includes('store:reservations:write') ||
      p.name.includes('store:settings:write') ||
      // permisos-roles F2 (12-dic-2026): lectura de lo que su panel por
      // defecto le muestra y supervisa (clientes,
      // planillas, separados, cotizaciones, opciones de producto, mesas, KDS,
      // menús y horarios). Sin esto cada pantalla respondía 403. NO
      // store:pos:access (incluye reembolsos), store:price-tiers:read (sin
      // apply_pricing_tier rompe el cobro) ni store:settings:read (abre pagos
      // y cuentas bancarias): «Para decidir».
      SUPERVISOR_READ_GAPS_F2.includes(p.name) ||
      // Impresión directa (Vendix Print): mandar a imprimir y resolver fallas.
      p.name === VENDIX_PRINT_PRINT ||
      LOYALTY_COUNTER_PERMISSIONS.includes(p.name) ||
      p.name === LOYALTY_ADJUST ||
      p.name === ATTENDANCE_SELF,

  );

  const supervisorSync = await syncRolePermissions(
    client,
    supervisorRole.id,
    supervisorPermissions.map((p) => p.id),
    'supervisor',
  );
  assignmentsCreated += supervisorSync.added;

  // Assign minimum permissions to employee
  const employeePermissions = allPermissions.filter(
    (p) =>
      p.name === 'store:workflows:start' ||
      p.name === 'store:workflows:task' ||
      p.name.includes('store:orders:create') ||
      p.name.includes('store:orders:read') ||
      // POS order flow (pay / ship / deliver / fast-track / cancel). The
      // substring 'store:orders:create' above does NOT match
      // 'store:orders:order_flow:create', so list these explicitly.
      p.name === 'store:orders:order_flow:create' ||
      p.name === 'store:orders:order_flow:read' ||
      p.name.includes('store:payments:process') ||
      p.name.includes('store:products:read') ||
      p.name.includes('store:categories:read') ||
      p.name.includes('store:brands:read') ||
      p.name.includes('store:customers:read') ||
      p.name.includes('store:coupons:read') ||
      p.name.includes('store:coupons:validate') ||
      p.name.includes('organization:addresses:read') ||
      p.name.includes('store:addresses:read') ||
      p.name.includes('store:taxes:read') ||
      p.name.includes('store:cash_registers:read') ||
      p.name.includes('store:cash_registers:open_session') ||
      p.name.includes('store:cash_registers:close_session') ||
      p.name.includes('store:cash_registers:movements') ||
      p.name.includes('store:reservations:read') ||
      p.name.includes('store:reservations:read:one') ||
      p.name.includes('store:dispatch_notes:create') ||
      p.name.includes('store:dispatch_notes:read') ||
      p.name.includes('store:dispatch_notes:read:one') ||
      p.name.includes('store:dispatch_notes:print') ||
      p.name.includes('store:reviews:read') ||
      p.name.includes('store:data_collection:submissions:read') ||
      p.name.includes('store:customers:history:read') ||
      p.name.includes('store:reservations:write') ||
      // Bandeja CRM: el vendedor atiende solo lo asignado (sin `assign`).
      p.name === 'store:crm_inbox:read' ||
      p.name === 'store:crm_inbox:manage' ||
      // Tareas y pipeline: solo las suyas (sin `crm_inbox:assign`).
      p.name === 'store:crm_tasks:manage' ||
      p.name === 'store:crm_pipeline:read' ||
      p.name === 'store:crm_pipeline:manage' ||
      // permisos-roles F2 (12-dic-2026): lo que su panel por defecto usa y el
      // cajero ya tiene: stock, promociones, opciones de producto, saldo de
      // billetera, crear reservas y la cola de reservas.
      // NO store:pos:access (incluye reembolsos), confirmar/entregar
      // remisiones (mueven inventario), store:customers:create (abre la carga
      // masiva y la importación con IA de clientes) ni store:settings:read
      // (abre pagos y cuentas bancarias): «Para decidir».
      EMPLOYEE_OPERATION_GAPS_F2.includes(p.name) ||
      // Impresión directa (Vendix Print): mandar a imprimir y resolver fallas.
      p.name === VENDIX_PRINT_PRINT ||
      p.name === ATTENDANCE_SELF,

  );

  const employeeSync = await syncRolePermissions(
    client,
    employeeRole.id,
    employeePermissions.map((p) => p.id),
    'employee',
  );
  assignmentsCreated += employeeSync.added;

  // Assign permissions to customer
  const customerPermissions = allPermissions.filter(
    (p) =>
      p.name.includes('auth.login') ||
      p.name.includes('auth.register.customer') ||
      p.name.includes('auth.profile') ||
      p.name.includes('auth.me') ||
      p.name.includes('auth.verify.email') ||
      p.name.includes('auth.resend.verification') ||
      p.name.includes('auth.forgot.owner.password') ||
      p.name.includes('auth.reset.owner.password') ||
      p.name.includes('auth.change.password') ||
      p.name.includes('auth.sessions') ||
      p.name.includes('auth.revoke.session') ||
      p.name.includes('auth.logout') ||
      p.name.includes('store:products:read') ||
      p.name.includes('store:products:read:store') ||
      p.name.includes('store:products:read:slug') ||
      p.name.includes('store:categories:read') ||
      p.name.includes('store:brands:read') ||
      p.name.includes('store:brands:read:store') ||
      p.name.includes('store:brands:read:slug') ||
      p.name.includes('store:orders:create') ||
      p.name.includes('store:orders:read') ||
      p.name.includes('store:orders:read:one') ||
      p.name.includes('organization:addresses:create') ||
      p.name.includes('organization:addresses:read') ||
      p.name.includes('organization:addresses:update') ||
      p.name.includes('organization:addresses:delete') ||
      p.name.includes('domains.resolve') ||
      p.name.includes('domains.check') ||
      p.name.includes('system.health'),
  );

  const customerSync = await syncRolePermissions(
    client,
    customerRole.id,
    customerPermissions.map((p) => p.id),
    'customer',
  );
  assignmentsCreated += customerSync.added;

  // Assign permissions to cashier (lectura amplia, escritura limitada)
  const cashierPermissions = allPermissions.filter(
    (p) =>
      // Flujos: inicia y atiende solicitudes
      p.name === 'store:workflows:start' ||
      p.name === 'store:workflows:task' ||
      // Autenticación básica
      p.name.includes('auth.login') ||
      p.name.includes('auth.logout') ||
      p.name.includes('auth.profile') ||
      p.name.includes('auth.me') ||
      p.name.includes('auth.sessions') ||
      p.name.includes('auth.change.password') ||
      // Productos - lectura
      p.name.includes('store:products:read') ||
      p.name.includes('store:products:read:one') ||
      p.name.includes('store:products:read:store') ||
      p.name.includes('store:products:read:slug') ||
      // Categorías - lectura
      p.name.includes('store:categories:read') ||
      p.name.includes('store:categories:read:one') ||
      // Marcas - lectura
      p.name.includes('store:brands:read') ||
      p.name.includes('store:brands:read:one') ||
      p.name.includes('store:brands:read:store') ||
      p.name.includes('store:brands:read:slug') ||
      // Órdenes - crear, leer, actualizar estado
      p.name.includes('store:orders:create') ||
      p.name.includes('store:orders:read') ||
      p.name.includes('store:orders:read:one') ||
      // POS order flow (pay / ship / deliver / fast-track / cancel). The
      // substring 'store:orders:create' above does NOT match
      // 'store:orders:order_flow:create', so list these explicitly.
      p.name === 'store:orders:order_flow:create' ||
      p.name === 'store:orders:order_flow:read' ||
      // 1060 paso 2 — reversa de entrega (restock/merma): el cajero la
      // necesita para corregir entregas; waiter/employee quedan fuera.
      p.name === 'store:orders:order_flow:cancel_delivered' ||
      // Cupones - leer y validar
      p.name.includes('store:coupons:read') ||
      p.name.includes('store:coupons:read:one') ||
      p.name.includes('store:coupons:validate') ||
      // Clientes - leer y crear (no actualizar ni eliminar)
      p.name.includes('store:customers:read') ||
      p.name.includes('store:customers:create') ||
      // Direcciones - leer, crear y actualizar (POS guarda/edita la dirección
      // del cliente al hacer checkout de envío)
      p.name.includes('organization:addresses:read') ||
      p.name.includes('organization:addresses:create') ||
      p.name.includes('store:addresses:read') ||
      p.name.includes('store:addresses:create') ||
      p.name.includes('store:addresses:update') ||
      // Impuestos - solo lectura
      p.name.includes('store:taxes:read') ||
      p.name.includes('store:taxes:read:one') ||
      // Caja - gestión completa de caja
      p.name.includes('store:cash_registers:read') ||
      p.name.includes('store:cash_registers:create') ||
      p.name.includes('store:cash_registers:update') ||
      p.name.includes('store:cash_registers:delete') ||
      p.name.includes('store:cash_registers:open_session') ||
      p.name.includes('store:cash_registers:close_session') ||
      p.name.includes('store:cash_registers:movements') ||
      p.name.includes('store:cash_registers:reports') ||
      // Reservas - leer y crear
      p.name.includes('store:reservations:read') ||
      p.name.includes('store:reservations:read:one') ||
      p.name.includes('store:reservations:create') ||
      p.name.includes('store:reservations:queue:read') ||
      // QUI-1012: el cajero programa la entrega de una venta ya hecha
      // («Programar entrega» en el detalle de la orden).
      p.name === 'store:scheduled_orders:create' ||
      // Remisiones - crear, leer, confirmar (no delete ni void)
      p.name.includes('store:dispatch_notes:create') ||
      p.name.includes('store:dispatch_notes:read') ||
      p.name.includes('store:dispatch_notes:read:one') ||
      p.name.includes('store:dispatch_notes:confirm') ||
      p.name.includes('store:dispatch_notes:deliver') ||
      p.name.includes('store:dispatch_notes:print') ||
      // Reseñas - solo lectura
      p.name.includes('store:reviews:read') ||
      p.name.includes('store:reviews:read:one') ||
      p.name.includes('store:reviews:read:stats') ||
      // POS - acceso
      p.name.includes('store:pos:access') ||
      // Inventario - solo lectura de stock
      p.name.includes('store:inventory:stock_levels:read') ||
      p.name.includes('store:inventory:locations:read') ||
      // Seriales - lectura (POS lista seriales disponibles al vender productos serializados)
      p.name === 'store:inventory:serial_numbers:read' ||
      // Ecommerce - solo lectura
      p.name.includes('store:ecommerce:read') ||
      // Configuración de tienda - solo lectura
      p.name.includes('store:settings:read') ||
      // Proveedores - solo lectura
      p.name.includes('store:inventory:suppliers:read') ||
      // Transferencias - solo lectura
      p.name.includes('store:stock-transfers:read') ||
      // Notificaciones - lectura
      p.name.includes('store:notifications:read') ||
      // Cola virtual - leer y gestionar
      p.name.includes('store:customer_queue:read') ||
      p.name.includes('store:customer_queue:manage') ||
      // Reservas - check-in y submissions
      p.name.includes('store:reservations:write') ||
      p.name.includes('store:data_collection:submissions:read') ||
      // Hotelería (H3.6, D10) — "Cargo a habitación" desde el POS.
      p.name === 'store:lodging:folio:charge' ||
      // Bandeja CRM: el cajero atiende solo lo asignado (sin `assign`).
      p.name === 'store:crm_inbox:read' ||
      p.name === 'store:crm_inbox:manage' ||
      // Tareas propias y pipeline en lectura (solo sus oportunidades).
      p.name === 'store:crm_tasks:manage' ||
      p.name === 'store:crm_pipeline:read' ||
      // permisos-cajero (hotfix 12-dic-2026): permisos que el flujo de caja
      // del POS pide y el cajero no tenía. Solo operar: nada de configuración
      // (sin invoicing:write/delete, perfiles fiscales, resoluciones,
      // conexiones DIAN ni recepción de documentos). Lista fijada en
      // `cashier-cash-flow-permissions.spec.ts` y en la migración
      // 20270312090000_cashier_cash_flow_permissions.
      // FE: leer la config DIAN (compuerta del botón «Factura») y el aviso de
      // titular (holder-check). Emitir/reintentar va por store:pos:access.
      p.name === 'invoicing:read' ||
      // Promociones automáticas del carrito (GET /store/promotions/active).
      p.name === 'store:promotions:read' ||
      // NO store:price-tiers:read (r1 H1): sin store:products:apply_pricing_tier
      // el cobro de una presentación pistoleada falla con 403
      // PRICING_TIER_PERMISSION_DENIED. Queda «Para decidir».
      // Grupos de opciones del producto al venderlo.
      p.name === 'store:product_options:read' ||
      // Saldo de billetera del cliente para pagar con ella (sin topup/adjust).
      p.name === 'store:wallets:read' ||
      // Disponibilidad de horarios al programar la entrega (ya tenía :create).
      p.name === 'store:scheduled_orders:read' ||
      // permisos-roles F2 (12-dic-2026): su panel muestra «Cotizaciones» y el
      // listado respondía 403. Solo leer: crear, editar y convertir llevan
      // precios y quedan «Para decidir».
      CASHIER_READ_GAPS_F2.includes(p.name) ||
      // Impresión directa (Vendix Print): mandar a imprimir y resolver fallas.
      p.name === VENDIX_PRINT_PRINT ||
      LOYALTY_COUNTER_PERMISSIONS.includes(p.name) ||
      p.name === ATTENDANCE_SELF ||
      // NO store:layaway:create (r1 H2): LayawayService.create acepta
      // unit_price/discount_amount del cliente sin exigir
      // store:pos:price_override, y sin store:layaway:read el POS cae en una
      // lista vacía. Queda «Para decidir».
      // Dominios públicos
      p.name.includes('domains.resolve') ||
      p.name.includes('domains.check') ||
      p.name.includes('system.health'),
  );

  const cashierSync = await syncRolePermissions(
    client,
    cashierRole.id,
    cashierPermissions.map((p) => p.id),
    'cashier',
  );
  assignmentsCreated += cashierSync.added;

  // Assign permissions to carrier (repartidor / conductor de planillas DSD)
  //
  // El rol carrier es operativo sobre /store/carrier/*: pool (listar planillas
  // disponibles para autoasignar), claim (tomar una planilla), dispatch (despachar
  // su planilla asignada), settle/release (liquidar o liberar paradas en ruta) y
  // close (cerrar/cuadrar al regresar). Necesita además lectura operativa de
  // remisiones, órdenes, clientes, direcciones, impuestos, caja (sin create/update/
  // delete de cajas) y notificaciones, más auth base y resolvers públicos.
  const carrierPermissions = allPermissions.filter(
    (p) =>
      // Autenticación básica
      p.name === 'auth.login' ||
      p.name === 'auth.logout' ||
      p.name === 'auth.profile' ||
      p.name === 'auth.me' ||
      p.name === 'auth:sessions' ||
      p.name === 'auth.change.password' ||
      // Permisos propios del rol carrier (pool, claim, ruta, dispatch, settle, release, close)
      p.name === 'store:carrier:pool:read' ||
      p.name === 'store:carrier:claim' ||
      p.name === 'store:carrier:route:read' ||
      p.name === 'store:carrier:dispatch' ||
      p.name === 'store:carrier:settle' ||
      p.name === 'store:carrier:release' ||
      p.name === 'store:carrier:close' ||
      p.name === 'store:carrier:stop:read' ||
      p.name === 'store:carrier:stop:update_address' ||
      // Planillas (admin view the carrier panel already shows): open the route,
      // its journey and live tracking (positions/sync require read:one), and
      // run it end to end. No create/update/delete/void of routes.
      p.name === 'store:dispatch_routes:read' ||
      p.name === 'store:dispatch_routes:read:one' ||
      p.name === 'store:dispatch_routes:dispatch' ||
      p.name === 'store:dispatch_routes:settle' ||
      p.name === 'store:dispatch_routes:release_stop' ||
      p.name === 'store:dispatch_routes:close' ||
      p.name === 'store:dispatch_routes:print' ||
      // Remisiones - lectura y captura en ruta (no update / delete / void / invoice)
      p.name === 'store:dispatch_notes:create' ||
      p.name === 'store:dispatch_notes:read' ||
      p.name === 'store:dispatch_notes:read:one' ||
      p.name === 'store:dispatch_notes:confirm' ||
      p.name === 'store:dispatch_notes:print' ||
      // Órdenes - solo lectura
      p.name === 'store:orders:read' ||
      p.name === 'store:orders:read:one' ||
      // Clientes - solo lectura
      p.name === 'store:customers:read' ||
      // Direcciones - solo lectura
      p.name === 'store:addresses:read' ||
      // Impuestos - solo lectura
      p.name === 'store:taxes:read' ||
      // Caja - apertura, cierre, movimientos y consulta (sin create/update/delete)
      p.name === 'store:cash_registers:read' ||
      p.name === 'store:cash_registers:open_session' ||
      p.name === 'store:cash_registers:close_session' ||
      p.name === 'store:cash_registers:movements' ||
      p.name === 'store:cash_registers:reports' ||
      // Notificaciones - lectura
      p.name === 'store:notifications:read' ||
      p.name === ATTENDANCE_SELF ||
      // Resolvers públicos + health
      p.name === 'domains.resolve' ||
      p.name === 'domains.check' ||
      p.name === 'system.health',
  );

  const carrierSync = await syncRolePermissions(
    client,
    carrierRole.id,
    carrierPermissions.map((p) => p.id),
    'carrier',
  );
  assignmentsCreated += carrierSync.added;

  // Assign permissions to waiter (renombrado de `mesero` en QUI-730b).
  //
  // Lista EXPLÍCITA (enumerada), nunca "subset de cashier": cashier no tiene
  // ninguna clave tables/table_sessions/kitchen_fire, así que un subconjunto
  // suyo dejaría al waiter sin poder abrir mesas ni disparar a cocina. El
  // subconjunto de LECTURA de productos y clientes refleja el que cashier ya
  // tiene (listado explícito, no derivado). ADR-2 cierra: el waiter SÍ cobra y
  // parte cuenta — `store:table_sessions:update` se asigna completo, con sus
  // tres capacidades (add-items, cerrar mesa, partir cuenta). Confirmar un pago
  // pendiente pide además manejar caja o validar pagos (QUI-1351).
  //
  // QUI-730b amplió la lista con los permisos que la función central del rol
  // exige (medido contra el backend vivo, ver ticket QUI-730). Decisiones:
  //  - SÍ `orders:{create,read,update}` + `orders:order_flow:{create,read}`
  //    — sin esto el waiter no puede tomar pedidos ni dispararlos a cocina.
  //  - SÍ `customers:create` — habilita «venta rápida por nombre» (QUI-734).
  //  - SÍ `tables:update` — marcar mesa como ocupada al abrir sesión.
  //  - NO `orders:delete` — borrado de órdenes queda para owner/admin.
  //  - NO `orders:bulk_print`, `orders:bulk_update` — flujo no es del waiter.
  const waiterPermissionNames: string[] = [
    // Mesas + cuenta abierta
    'store:tables:read',
    'store:tables:update',
    'store:table_sessions:read',
    'store:table_sessions:update',
    // CP-POLLO-ARABE-727 F.1 Round 2 (B1) — abrir mesa: `POST /store/table-sessions`
    // exige `table_sessions:create` (table-sessions.controller.ts:109). Sin él,
    // la primera acción del waiter (abrir una mesa disponible) falla con 403.
    'store:table_sessions:create',
    // CP-POLLO-ARABE-727 F.1 Round 2 (B2) — cobrar: el cobro de mesa
    // (`payTableSession` → `POST /store/payments/pos`) exige `store:pos:access`
    // (payments.controller.ts:245). ADR-2 declara "waiter SÍ cobra y parte
    // cuenta"; sin este permiso el waiter no puede cerrar el cobro de una mesa.
    'store:pos:access',
    // Disparar a cocina — `read` es necesario para `POST /kitchen-fire/preview`
    // (previewFire, kitchen-fire.controller.ts:82 exige `kitchen_fire:read`),
    // que el waiter llama ANTES de `fireOrderItems` (`kitchen_fire:create`) al
    // disparar un plato preparado. Sin `read`, el waiter recibe 403 en el
    // preview y no puede disparar (GAP-1 detectado en C.2/QUI-730).
    'store:kitchen_fire:read',
    'store:kitchen_fire:create',
    // Entregar en mesa — `POST /kitchen-fire/tickets/:id/delivered`
    // (kitchen-fire.controller.ts:367 exige `kitchen_fire:update`): entregar
    // es decisión de servicio y la toma el mesero desde su botón del KDS.
    // Sin este permiso el waiter ve el ticket en `ready` pero recibe 403 al
    // intentar entregarlo. NOTA: la llave es gruesa (cubre también
    // `start`/`ready`/`cancel`/`revert` del mismo controller) y no existe
    // permiso fino de solo-entregar; se acepta porque el waiter ya posee
    // cancel de items a nivel de sesión y `orders:update`, el tablero KDS
    // muestra el estado en tiempo real y `revert` permite deshacer.
    'store:kitchen_fire:update',
    // QUI-730b — pedidos: el waiter crea, lee y actualiza órdenes, y dispara
    // el flujo de orden (create + read del state machine). order_flow:update
    // (reactivate/cancel) queda fuera — es acción de owner/admin.
    'store:orders:create',
    'store:orders:read',
    'store:orders:update',
    'store:orders:order_flow:create',
    'store:orders:order_flow:read',
    // QUI-730b — venta rápida por nombre (QUI-734): el waiter crea clientes
    // sin pasar por la pantalla de Customers; sin :create falla con 403.
    'store:customers:create',
    // Lectura de recetas — necesaria para el picker de exclusiones del waiter
    // (`add-items-modal openRecipePicker` → `GET /recipes/by-product/:id`,
    // recipes.controller.ts:82 exige `recipes:read`). Sin ella, el picker
    // falla en silencio y el waiter no puede marcar "sin papas" (GAP-2, C.2).
    'store:recipes:read',
    // Lectura de productos (mismo subset read que cashier)
    'store:products:read',
    'store:products:read:one',
    'store:products:read:store',
    'store:products:read:slug',
    // Lectura de clientes (mismo subset read que cashier)
    'store:customers:read',
    // Hotfix meseros-direcciones (22-dic-2026): el mesero prevende con
    // domicilio y «Guardar» (pos-shipping-step) crea o edita la dirección en
    // la libreta del cliente: `POST /store/addresses` (create) y
    // `PATCH /store/addresses/:id` (update, también el backfill de
    // coordenadas). `read` lista las direcciones guardadas del cliente. Mismo
    // trío que cashier; `store:addresses:delete` queda fuera a propósito.
    'store:addresses:read',
    'store:addresses:create',
    'store:addresses:update',
    // Hotelería (H3.6, D10) — "Cargo a habitación" al cerrar la mesa.
    'store:lodging:folio:charge',
    // permisos-roles F2 (12-dic-2026): lecturas que el POS en modo
    // restaurante y su panel por defecto piden y que fallaban en silencio
    // (menú activo sin secciones, filtros vacíos, sin adiciones, impuestos,
    // promociones y KDS). Solo leer: abrir/cerrar turno de KDS,
    // cupones, listas de precios y crear/editar reservas quedan «Para decidir».
    ...WAITER_READ_GAPS_F2,
    // Impresión directa (Vendix Print): mandar a imprimir y resolver fallas.
    VENDIX_PRINT_PRINT,
    ...LOYALTY_COUNTER_PERMISSIONS,
    ATTENDANCE_SELF,
  ];

  const waiterPermissions = allPermissions.filter((p) =>
    waiterPermissionNames.includes(p.name),
  );

  const waiterSync = await syncRolePermissions(
    client,
    waiterRole.id,
    waiterPermissions.map((p) => p.id),
    'waiter',
  );
  assignmentsCreated += waiterSync.added;

  // 🔴 CP-POLLO-ARABE-727 F.1 Round 4 (H1) — syncRolePermissions es
  // additive-only (su docstring describe el set-difference, la implementación
  // solo hace createMany). `waiter` es rol de lista explícita (ADR-2): si
  // arrastra algún permiso fuera de la canónica (DB sembrada con una lista
  // intermedia de la épica), queda huérfano. Revocación explícita idempotente
  // por rol (mismo patrón que owner/admin/manager con `superadmin:*`):
  // deleteMany sobre el complemento de la lista canónica — no-op en re-runs.
  const waiterRevokeIds = waiterPermissions.map((p) => p.id);
  if (waiterRevokeIds.length > 0) {
    const revokeWaiter = await client.role_permissions.deleteMany({
      where: {
        role_id: waiterRole.id,
        permission_id: { notIn: waiterRevokeIds },
      },
    });
    if (revokeWaiter.count > 0) {
      console.log(
        `   🗑️  Revoked ${revokeWaiter.count} non-canonical permissions from waiter (QUI-727 F.1 H1 — ADR-2)`,
      );
    }
  }

  // Assign permissions to cocina — QUI-727 (A.1) / ADR-2 / ADR-10.
  //
  // Cocina NO ve dinero: `store:products:read` se le asigna con proyección
  // reducida (sin cost_price / profit_margin / precio de venta), garantizada en
  // products.service.ts por rol. `store:kds:*` = todos los permisos kds
  // existentes (estaciones + turnos de estación).
  //
  // 🔴 CP-POLLO-ARABE-727 F.1 — `store:table_sessions:read` NO se asigna:
  // abre el detalle de cuenta de mesa (grand_total / subtotal / tax /
  // discount / pagos pendientes), dinero que ADR-10 prohíbe para cocina. El
  // cocinero no usa esa superficie (su tablero es kds / kitchen_fire /
  // kds_sessions). `store:tables:read` se conserva: el floor-map es una lista
  // de mesas sin montos.
  const kitchenPermissionNames: string[] = [
    // Tickets de cocina
    'store:kitchen_fire:read',
    'store:kitchen_fire:update',
    // QUI-730b — DELIBERADO: `store:kds:create` y `store:kds:delete` se
    // QUITAN del rol kitchen. Crear y borrar estaciones KDS es tarea de
    // admin/owner, no del cocinero (sobre-otorgado histórico). Si un cocinero
    // reporta 403 al intentar crear/borrar una estación, NO es regresión —
    // es la decisión de producto documentada en QUI-730b. Cualquier ticket
    // derivado debe elevar la pregunta a producto, no devolver el permiso.
    'store:kds:read',
    'store:kds:update',
    'store:kds_sessions:read',
    'store:kds_sessions:create',
    'store:kds_sessions:update',
    // Mesas (solo el floor-map, sin montos) — NO table_sessions (ver arriba)
    'store:tables:read',
    // Lectura de recetas — CP-POLLO-ARABE-727 F.1 Round 2 (m): el detalle del
    // ticket en el KDS (`kds-ticket-detail-modal` → `GET /recipes/by-product/:id`,
    // recipes.controller.ts:80 exige `recipes:read`) necesita ver el árbol de la
    // receta del plato. Sin él el cocinero ve "receta no disponible" en el detalle.
    //
    // ⚠️ Este permiso NO es inocuo por sí solo: la premisa original ("la receta no
    // lleva montos, solo insumos") fue REFUTADA en F.1 Round 4 (H2). `recipes:read`
    // también abre `GET /store/recipes` y `GET /store/recipes/:id`, que sí
    // seleccionan `product.base_price` y `component_product.cost_price`. ADR-10 se
    // sostiene porque `recipes.service.ts` aplica `stripCocinaRecipeMoney` en
    // findAll (:221) y findOne (:270) cuando el actor es kitchen; `findByProduct`
    // —el que usa el KDS— nunca llevó montos. Si ese strip se quita, este permiso
    // vuelve a exponer dinero a kitchen.
    'store:recipes:read',
    // Productos con proyección reducida (sin dinero)
    'store:products:read',
    // La cocina gestiona sus propias órdenes de producción (decisión del
    // dueño): crear y completar producción es tarea del cocinero, no del
    // encargado. `kitchen_fire:{cancel,resend}` quedan DELIBERADAMENTE fuera
    // — gestión avanzada de tickets = admin/encargado vía detalle de orden
    // (la UI gatea esos botones por permiso en vez de ofrecer un 403).
    // `table_sessions:read` sigue fuera por ADR-10 (expone dinero).
    'store:production_orders:read',
    'store:production_orders:create',
    'store:production_orders:update',
    // Vendix Print: solo comandas. Ticket y factura llevan dinero y piden además
    // un permiso que cocina no tiene (POS_DOCUMENT_PERMISSIONS, ADR-10).
    VENDIX_PRINT_PRINT,
    ATTENDANCE_SELF,
  ];

  const kitchenPermissions = allPermissions.filter((p) =>
    kitchenPermissionNames.includes(p.name),
  );

  const kitchenSync = await syncRolePermissions(
    client,
    kitchenRole.id,
    kitchenPermissions.map((p) => p.id),
    'kitchen',
  );
  assignmentsCreated += kitchenSync.added;

  // 🔴 CP-POLLO-ARABE-727 F.1 Round 4 (H1) — kitchen perdió
  // `store:table_sessions:read` en F.1 Round 1 (ADR-10: abre el detalle de
  // cuenta de mesa — `order.grand_total`). Como syncRolePermissions no revoca,
  // cualquier DB sembrada con la lista pre-Round-1 conserva el permiso y kitchen
  // sigue leyendo dinero vía `GET /store/table-sessions/:id`. La revocación
  // explícita es el complemento de la lista canónica de kitchen: quita
  // `table_sessions:read` (y cualquier otro resto, incluyendo `kds:create` y
  // `kds:delete` que se quitaron en QUI-730b) y es no-op en re-runs.
  const kitchenRevokeIds = kitchenPermissions.map((p) => p.id);
  if (kitchenRevokeIds.length > 0) {
    const revokeKitchen = await client.role_permissions.deleteMany({
      where: {
        role_id: kitchenRole.id,
        permission_id: { notIn: kitchenRevokeIds },
      },
    });
    if (revokeKitchen.count > 0) {
      console.log(
        `   🗑️  Revoked ${revokeKitchen.count} non-canonical permissions from kitchen (QUI-727 F.1 H1 — ADR-10 + QUI-730b sobre-otorgado)`,
      );
    }
  }

  // H0.5 — roles base de hotelería (D10): lista explícita y canónica en
  // `LODGING_ROLE_PERMISSIONS`, cubierta por su spec. Roles nuevos: el sync
  // aditivo basta, no hay asignaciones previas que revocar.
  for (const role of [receptionistRole, housekeeperRole]) {
    const names = LODGING_ROLE_PERMISSIONS[role.name];
    const ids = allPermissions
      .filter((p) => names.includes(p.name))
      .map((p) => p.id);
    const sync = await syncRolePermissions(client, role.id, ids, role.name);
    assignmentsCreated += sync.added;
  }

  // Manufactura (MVP) — roles de planta: lista explícita, roles nuevos (el sync
  // aditivo basta). owner/admin/manager/supervisor ya reciben todo `store:*`
  // por su filtro, incluidos los permisos `store:manufacturing:*`.
  const manufacturingRolePermissions: Array<
    [{ id: number; name: string }, string[]]
  > = [
    [
      plantManagerRole,
      [
        ...allPermissions
          .filter((p) => p.name.startsWith('store:manufacturing:'))
          .map((p) => p.name),
        // permisos-roles F2: selector de productos de la fórmula y de bodegas.
        ...MANUFACTURING_READ_GAPS_F2.plant_manager,
      ],
    ],
    [
      productionPlannerRole,
      [
        'store:manufacturing:formulas:read',
        'store:manufacturing:orders:read',
        'store:manufacturing:orders:create',
        'store:manufacturing:orders:update',
        'store:manufacturing:settings:read',
        // permisos-roles F2: selector de productos de la fórmula y de bodegas.
        ...MANUFACTURING_READ_GAPS_F2.production_planner,
      ],
    ],
    [
      productionOperatorRole,
      [
        'store:manufacturing:formulas:read',
        'store:manufacturing:orders:read',
        'store:manufacturing:orders:update',
        // permisos-roles F2: ver los productos de la fórmula que ejecuta.
        ...MANUFACTURING_READ_GAPS_F2.production_operator,
      ],
    ],
  ];
  for (const [role, names] of manufacturingRolePermissions) {
    const ids = allPermissions
      .filter((p) => names.includes(p.name) || p.name === ATTENDANCE_SELF)
      .map((p) => p.id);
    const sync = await syncRolePermissions(client, role.id, ids, role.name);
    assignmentsCreated += sync.added;
  }

  // QUI-1199 (r3 H26): additive derivation of the templates permissions for
  // every role (system or custom) that already holds the old ones of all three
  // channels. Never revokes; a row marked `granted = false` is neither counted
  // as held nor re-granted (createMany skips the existing row).
  const templatePermissionIds = new Map(
    allPermissions
      .filter((p) => p.name.startsWith('store:templates:'))
      .map((p) => [p.name, p.id]),
  );
  const rolesForTemplates = await client.roles.findMany({
    where: { name: { not: 'super_admin' } },
    select: { id: true, name: true },
  });
  for (const role of rolesForTemplates) {
    const held = await client.role_permissions.findMany({
      where: { role_id: role.id, granted: true },
      select: { permissions: { select: { name: true } } },
    });
    const implied = templatesPermissionsImpliedBy(
      held.map((row) => row.permissions.name),
    )
      .map((name) => templatePermissionIds.get(name))
      .filter((id): id is number => id !== undefined);
    if (implied.length === 0) continue;
    const sync = await syncRolePermissions(
      client,
      role.id,
      implied,
      `${role.name} (plantillas)`,
    );
    assignmentsCreated += sync.added;
  }

  return {
    permissionsCreated,
    rolesCreated,
    assignmentsCreated,
  };
}
