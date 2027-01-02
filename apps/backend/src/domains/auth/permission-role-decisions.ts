/**
 * Registro ÚNICO de decisiones de permisos por rol base que NO son una
 * asignación en el seed. Lo leen:
 *  - `permission-role-coverage.guard.spec.ts` (guard de CI): todo permiso usado
 *    en `@Permissions(...)` debe existir en el seed y tenerlo algún rol base
 *    distinto de super_admin/owner/admin, o figurar aquí.
 *  - `role-permission-gaps-f2.spec.ts`: ningún rol recibe lo de PENDING_DECISION.
 *
 * Checklist completo: `skills/vendix-permissions/SKILL.md`
 * («Adding Or Changing A Permission»).
 */

/**
 * Importador universal (u6-00b, 23-dic-2026): ningún rol operativo entra. Los
 * decididos son owner (los seis), admin (sin `archive:delete`) y manager (use,
 * read y revert); el gerente sin `archive:*` es una exclusión decidida (D21), no
 * algo pendiente. `customer` no es personal de la tienda: no se le ofrece.
 */
const IMPORTS_PENDING_DECISION: readonly string[] = [
  // Carga masiva: crea miles de productos, clientes, proveedores y existencias
  // (con sus asientos) en una sola confirmación.
  'store:imports:use',
  // Datos personales: filas, historial y documentos que subieron otras personas.
  'store:imports:read',
  // Escritura masiva: deshace de una vez todo lo que cargó una importación.
  'store:imports:revert',
  // Datos personales en masa: descarga el archivo completo del sistema anterior.
  'store:imports:archive:read',
  // Irreversible: elimina la única copia del archivo original.
  'store:imports:archive:delete',
  // Datos personales en masa: descarga en Excel las filas del sistema anterior (u6-04).
  'store:imports:archive:export',
];

/**
 * Cartera de apertura del Importador (u3-12, odd/tasks/importador-universal.md
 * §5.5): owner, admin y fiscal_supervisor. Los demás no la reciben: crea deuda
 * de clientes y con proveedores, con su asiento, sin venta ni compra detrás.
 * El contador (`accountant`) queda para Rafael: el plan se escribió antes de
 * que existiera el rol.
 */
const OPENING_PORTFOLIO_PENDING_DECISION: readonly string[] = [
  // Dinero: crea cuentas por cobrar.
  'store:accounts_receivable:import_opening',
  // Dinero: crea cuentas por pagar.
  'store:accounts_payable:import_opening',
];

/**
 * Tarjeta de fidelidad (QUI-1492): decidido en el plan (§12), no pendiente.
 * Regalar o quitar sellos vale dinero y configurarla fija los premios: el mostrador
 * no hace ninguna de las dos.
 */
const LOYALTY_NOT_AT_COUNTER: readonly string[] = [
  'store:loyalty:adjust',
  'store:loyalty:manage',
];
/** Roles que no atienden el cobro: ven datos de clientes sin necesitarlos. */
const LOYALTY_NONE: readonly string[] = [
  'store:loyalty:read',
  'store:loyalty:enroll',
  'store:loyalty:redeem',
  ...LOYALTY_NOT_AT_COUNTER,
];

/**
 * «Para decidir»: permisos que un rol base NO recibe todavía porque tocan
 * dinero, precio, configuración, fiscal, datos personales o porque la «lectura»
 * escribe o exporta. Clave = rol de sistema; un comentario encima de cada
 * permiso dice el riesgo. Anotar aquí cuenta como decisión explícita: el guard
 * de CI lo acepta aunque ningún rol base lo tenga. Origen: permisos-roles F2
 * (12-dic-2026).
 */
export const PENDING_DECISION: Record<string, string[]> = {
  manager: [...OPENING_PORTFOLIO_PENDING_DECISION],
  cashier: [
    'store:quotations:create',
    'store:quotations:update',
    'store:quotations:convert',
    'invoicing:write',
    'store:price-tiers:read',
    'store:layaway:create',
    ...IMPORTS_PENDING_DECISION,
    ...LOYALTY_NOT_AT_COUNTER,
    ...OPENING_PORTFOLIO_PENDING_DECISION,
  ],
  supervisor: [
    'store:pos:access',
    'store:price-tiers:read',
    'store:cash_registers:movements',
    // También protege exportaciones XLSX masivas de analítica.
    'store:analytics:read',
    // Abre los métodos de pago, el listado de pagos y las cuentas bancarias.
    'store:settings:read',
    ...IMPORTS_PENDING_DECISION,
    'store:loyalty:manage',
    ...OPENING_PORTFOLIO_PENDING_DECISION,
  ],
  employee: [
    'store:pos:access',
    'store:dispatch_notes:confirm',
    'store:dispatch_notes:deliver',
    // También abre la carga masiva y la importación con IA de clientes;
    // separarlas exige un permiso nuevo (ticket aparte).
    'store:customers:create',
    // Abre los métodos de pago, el listado de pagos y las cuentas bancarias.
    'store:settings:read',
    ...IMPORTS_PENDING_DECISION,
    ...LOYALTY_NONE,
    ...OPENING_PORTFOLIO_PENDING_DECISION,
  ],
  waiter: [
    'store:kds_sessions:create',
    'store:kds_sessions:update',
    'store:coupons:validate',
    'store:price-tiers:read',
    'store:reservations:create',
    'store:reservations:update',
    // Exporta un XLSX de hasta 10.000 reservas con teléfono y abre los
    // formularios de recolección con datos personales.
    'store:reservations:read',
    ...IMPORTS_PENDING_DECISION,
    ...LOYALTY_NOT_AT_COUNTER,
    ...OPENING_PORTFOLIO_PENDING_DECISION,
  ],
  receptionist: [
    'store:coupons:validate',
    'store:price-tiers:read',
    'store:settings:read',
    ...IMPORTS_PENDING_DECISION,
    ...LOYALTY_NONE,
    ...OPENING_PORTFOLIO_PENDING_DECISION,
  ],
  fiscal_supervisor: [
    'invoicing:write',
    'store:exogenous:preview',
    'organization:exogenous:preview',
    'taxes:ica:report',
    'store:payroll:runs:manage',
    'organization:accounts_payable:export',
    // También protege el recálculo de la retención del empleado (escribe).
    'store:payroll:employees:read',
    // GET runs/:id/dian-status cambia el estado de la corrida y contabiliza
    // retenciones; GET pila/generate y pila/flat-file anulan la planilla vigente.
    'store:payroll:runs:read',
    'organization:payroll:runs:read',
    // Salarios por persona y 6 descargas XLSX/PDF (store/reports/payroll/*/export*).
    'store:payroll:read',
    // Desprendible PDF de cada persona (payslip/pdf).
    'payroll:read',
    // GET advances y advances/:id marcan como `overdue` las cuotas vencidas.
    'store:payroll:advances:read',
    // reports/:id/download sube a S3 y guarda file_key la primera vez;
    // auxiliary/:year/download trae la hoja de nómina por empleado.
    'exogenous:read',
    'organization:exogenous:read',
    // consolidation/sessions/:id/export sube un archivo a S3 en cada llamada.
    'reports:financial:read',
    // listEmployees devuelve la fila completa de cada empleado de toda la
    // organización: salario, cuenta bancaria, documento (como store:payroll:employees:read).
    'organization:payroll:employees:read',
    // El menú Cartera de organización exige `cartera_dashboard`, que el panel
    // por defecto del rol no trae.
    'organization:accounts_receivable:read',
    'organization:accounts_payable:read',
    // Formulario 220 por empleado (certificates/employee/:employeeId), con
    // salario y deducciones.
    'withholding:read',
    // Exporta la bitácora fiscal de Vex (store/vex-fiscal-log/export).
    'store:accounting:reports:read',
    ...IMPORTS_PENDING_DECISION,
    ...LOYALTY_NONE,
  ],
  // C5 (Parte C): rol `accountant` (Contador). Lo que NO recibe a propósito
  // (la lista completa de grupos excluidos está en ACCOUNTANT_PERMISSIONS, seed).
  // Alcance que SÍ conserva y queda declarado aparte: ACCOUNTANT_DECLARED_SCOPE
  // (withholding:read abre el Formulario 220 con salarios; withholding:write
  // fija account_code en conceptos de retención).
  accountant: [
    // Reglas de Luna (13-dic): fuera de «contabilidad e impuestos», con datos
    // personales (nómina) o con efectos de escritura ajenos.
    'store:payroll:runs:read',
    'organization:payroll:runs:read',
    'store:payroll:runs:manage',
    'organization:payroll:runs:manage',
    'store:payroll:advances:read',
    'store:payroll:employees:read',
    'organization:payroll:employees:read',
    'store:payroll:read',
    'payroll:read',
    'store:accounts_payable:export',
    'organization:accounts_payable:export',
    // Escrituras de facturación: el contador lee, no emite ni edita.
    'invoicing:write',
    // Identidad y estado fiscal: solo lectura (punto 7, fuera de alcance).
    'store:settings:fiscal_data:write',
    'store:settings:fiscal_status:write',
    // Cuentas por defecto y mapeos: #1836 gobierna quién escribe ahí.
    'store:accounting:account_mappings:create',
    'store:accounting:account_mappings:update',
    'store:accounting:chart_of_accounts:create',
    'store:accounting:chart_of_accounts:update',
    // Configuración general de la tienda (decisión del 12-dic): abre métodos de
    // pago, listado de pagos y cuentas bancarias.
    'store:settings:read',
    // Usuarios y roles de la tienda.
    'store:users:read',
    'store:users:create',
    'store:users:update',
    // Borrados: el contador no borra datos maestros ni fiscales.
    'withholding:delete',
    'store:taxes:delete',
    'store:accounting:journal_entries:delete',
    'store:accounting:fiscal_periods:delete',
    // r5 H3 · consolidación: recibe `consolidation:read` (ver y exportar), no
    // la escritura. `store:accounting:consolidation:write` abre crear, iniciar,
    // completar y cancelar sesiones, eliminar operaciones entre compañías de
    // todas las tiendas de la organización y BORRAR ajustes manuales
    // (store/accounting/consolidation/consolidation.controller.ts:56-175,
    // DELETE adjustments/:adj_id). Mismo criterio que los borrados de arriba
    // y efecto sobre otras tiendas: queda para Rafael.
    'store:accounting:consolidation:write',
    ...IMPORTS_PENDING_DECISION,
    ...LOYALTY_NONE,
    ...OPENING_PORTFOLIO_PENDING_DECISION,
  ],
  kitchen: [...IMPORTS_PENDING_DECISION, ...LOYALTY_NONE, ...OPENING_PORTFOLIO_PENDING_DECISION],
  housekeeper: [...IMPORTS_PENDING_DECISION, ...LOYALTY_NONE, ...OPENING_PORTFOLIO_PENDING_DECISION],
  carrier: [...IMPORTS_PENDING_DECISION, ...LOYALTY_NONE, ...OPENING_PORTFOLIO_PENDING_DECISION],
  plant_manager: [...IMPORTS_PENDING_DECISION, ...LOYALTY_NONE, ...OPENING_PORTFOLIO_PENDING_DECISION],
  production_planner: [...IMPORTS_PENDING_DECISION, ...LOYALTY_NONE, ...OPENING_PORTFOLIO_PENDING_DECISION],
  production_operator: [...IMPORTS_PENDING_DECISION, ...LOYALTY_NONE, ...OPENING_PORTFOLIO_PENDING_DECISION],
};

/**
 * C5 (Parte C) · alcance declarado del Contador: permisos que el rol SÍ recibe
 * aunque abren más de lo que su nombre sugiere. Están dentro de «retenciones»
 * (pedido C5: «ve TODO lo de contabilidad e impuestos: retenciones, …») y se
 * conservan por decisión registrada; no son exclusiones (no van en
 * PENDING_DECISION). `accountant-role.spec.ts` comprueba que el seed los da.
 */
export const ACCOUNTANT_DECLARED_SCOPE: Record<string, string> = {
  'withholding:read':
    'Abre el Formulario 220 por empleado, con salario y deducciones ' +
    '(store/withholding-tax/withholding-tax.controller.ts:245, ' +
    'certificates/employee/:employeeId).',
  'withholding:write':
    'Abre todas las escrituras de Retenciones (store/withholding-tax/' +
    'withholding-tax.controller.ts): crear y editar conceptos de retención, ' +
    'incluido su account_code (:109, :127; la única escritura de cuenta que ' +
    'conserva, D3: no escribe cuentas ni mapeos), registrar valores UVT ' +
    '(:159), aplicar retenciones a una factura (:206) y resolver retenciones ' +
    'tardías (:86); en Vex, la tool ' +
    'configure_withholding_and_ica (ai-engine/tools/domains/fiscal-vex.tools.ts:748).',
};

export interface AllowlistEntry {
  /** Fecha (AAAA-MM-DD) en que la entrada entró a la lista. */
  since: string;
  /** Por qué ningún rol base distinto de super_admin/owner/admin lo tiene. */
  reason: string;
}

/** Foto de la deuda al crear el guard (permisos F3). */
const SNAPSHOT = '2026-12-12';

/** Motivos compartidos; cada uno cita la decisión que ya documenta el seed. */
const R = {
  SUPERADMIN_PLATFORM:
    'Superficie de plataforma: solo super_admin (QUI-771, QUI-600-ext). Es permiso de sistema; organization/roles no deja asignarlo a un rol de organización (ORG_PERM_001).',
  SUPERADMIN_NO_ROW:
    'Sin fila en el seed: el endpoint es de plataforma y solo lo alcanza super_admin por el bypass del guard. Nadie más puede recibirlo hasta que exista la fila (Para decidir: crear la fila o cambiar el decorador a un permiso sembrado).',
  PLATFORM_CRM:
    'Vendix Platform: solo super_admin y el rol «Comercial Vendix» de la org plataforma (platform-crm-role.seed.ts); no es rol base.',
  SUPPLIER_WRITES_ORG_ADMIN:
    'Escritura de proveedores de tienda movida a ORG_ADMIN: el filtro del manager la excluye a propósito (seed, managerPermissions). Hueco de front: el gerente en alcance STORE ve los botones (suppliers.component.ts:177-179) y recibe 403.',
  SELLER_CORRECTION_OWNER_ADMIN:
    'Corregir el vendedor de una orden cambia a quién se atribuye la venta: solo quien administra usuarios (QUI-1284)',
  STORE_SECURITY_OWNER_ADMIN:
    'Sesiones, accesos y auditoría del personal: solo quien administra usuarios (QUI-1228)',
  ATTENDANCE_OWNER_ADMIN:
    'Reporte, correcciones y configuración de asistencia: «llegan solos a dueño y administrador» (QUI-1375)',
  STORE_USERS_OWNER_ADMIN:
    'Gestión de usuarios de tienda exclusiva de owner/admin por decisión de negocio: el manager no administra usuarios (seed, managerPermissions).',
  CRM_CAMPAIGNS_SPEND_MONEY:
    'Campañas masivas gastan dinero (SMS/WhatsApp): solo owner/admin (PLAN-CRM §4.1).',
  WORKFLOWS_DESIGN_OWNER_ADMIN:
    'Flujos: diseñar, forzar/cancelar y administrar grupos queda para owner/admin; el gerente lee, inicia y atiende (odd flujos-ai-business §5.5).',
  API_KEYS_CREDENTIALS:
    'API keys: credenciales de integración, solo owner/admin (odd flujos-ai-business §5.5).',
  EXTERNAL_AI_CONNECTION:
    'Conectar una IA externa saca datos de la tienda: nace para owner/admin, y el dueño se lo da a quien quiera (QUI-1385).',
  TRASH_OWNER_ADMIN:
    'Papelera de reciclaje (QUI-1530): elimina para siempre; por decisión de negocio, solo owner/admin.',
  RECEIVED_MATCH_HISTORY:
    'Documentos recibidos: las asignaciones modifican historial comercial; solo owner/admin (seed, managerPermissions).',
  RECEIVED_ORG_ADMIN:
    'Documentos recibidos: conexiones de correo, eventos DIAN y espacio de organización requieren ORG_ADMIN; el gerente conserva read/import/review de tienda.',
  ORG_GOVERNANCE:
    'Gobierno de la organización (dominios, datos de la organización, roles): solo owner/admin (seed, managerPermissions).',
  ORG_INVENTORY_ORG_ADMIN:
    'Inventario nativo de organización (operating scope ORGANIZATION): solo ORG_ADMIN; ningún rol base de organización distinto de owner/admin lo opera.',
} as const;

/**
 * Permisos usados en `@Permissions` que existen en el seed pero ningún rol
 * base distinto de super_admin/owner/admin tiene, por decisión documentada.
 * NO agregues entradas para silenciar el guard: un permiso nuevo se asigna en
 * el seed + migración o va a PENDING_DECISION. Entrada nueva aquí solo para
 * superficie de plataforma o una exclusión de negocio explícita, con motivo.
 */
export const NO_BASE_ROLE_ALLOWLIST: Record<string, AllowlistEntry> = {
  'invoicing:received:connections:configure': {
    since: SNAPSHOT,
    reason: R.RECEIVED_ORG_ADMIN,
  },
  'invoicing:received:connections:sync': {
    since: SNAPSHOT,
    reason: R.RECEIVED_ORG_ADMIN,
  },
  'invoicing:received:events:configure': {
    since: SNAPSHOT,
    reason: R.RECEIVED_ORG_ADMIN,
  },
  'invoicing:received:events:emit': {
    since: SNAPSHOT,
    reason: R.RECEIVED_ORG_ADMIN,
  },
  'invoicing:received:match:confirm': {
    since: SNAPSHOT,
    reason: R.RECEIVED_MATCH_HISTORY,
  },
  'invoicing:received:match:revoke': {
    since: SNAPSHOT,
    reason: R.RECEIVED_MATCH_HISTORY,
  },
  'organization:domains:create': { since: SNAPSHOT, reason: R.ORG_GOVERNANCE },
  'organization:domains:delete': { since: SNAPSHOT, reason: R.ORG_GOVERNANCE },
  'organization:domains:read': { since: SNAPSHOT, reason: R.ORG_GOVERNANCE },
  'organization:domains:update': { since: SNAPSHOT, reason: R.ORG_GOVERNANCE },
  'organization:domains:verify': { since: SNAPSHOT, reason: R.ORG_GOVERNANCE },
  'organization:inventory:adjustments:approve': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:adjustments:create': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:adjustments:delete': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:adjustments:read': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:batches:read': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:locations:create': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:locations:delete': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:locations:update': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:serial-numbers:read': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:suppliers:create': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:suppliers:delete': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:suppliers:update': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:transactions:read': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:transfers:approve': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:transfers:cancel': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:transfers:complete': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:transfers:create': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:transfers:dispatch': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:inventory:transfers:read': {
    since: SNAPSHOT,
    reason: R.ORG_INVENTORY_ORG_ADMIN,
  },
  'organization:invoicing:received:connections:configure': {
    since: SNAPSHOT,
    reason: R.RECEIVED_ORG_ADMIN,
  },
  'organization:invoicing:received:connections:sync': {
    since: SNAPSHOT,
    reason: R.RECEIVED_ORG_ADMIN,
  },
  'organization:invoicing:received:events:configure': {
    since: SNAPSHOT,
    reason: R.RECEIVED_ORG_ADMIN,
  },
  'organization:invoicing:received:events:emit': {
    since: SNAPSHOT,
    reason: R.RECEIVED_ORG_ADMIN,
  },
  'organization:invoicing:received:import': {
    since: SNAPSHOT,
    reason: R.RECEIVED_ORG_ADMIN,
  },
  'organization:invoicing:received:match:confirm': {
    since: SNAPSHOT,
    reason: R.RECEIVED_MATCH_HISTORY,
  },
  'organization:invoicing:received:match:revoke': {
    since: SNAPSHOT,
    reason: R.RECEIVED_MATCH_HISTORY,
  },
  'organization:invoicing:received:review': {
    since: SNAPSHOT,
    reason: R.RECEIVED_ORG_ADMIN,
  },
  'organization:organizations:read': {
    since: SNAPSHOT,
    reason: R.ORG_GOVERNANCE,
  },
  'organization:organizations:update': {
    since: SNAPSHOT,
    reason: R.ORG_GOVERNANCE,
  },
  'organization:roles:permissions:read': {
    since: SNAPSHOT,
    reason: R.ORG_GOVERNANCE,
  },
  'platform:crm_link:manage': { since: SNAPSHOT, reason: R.PLATFORM_CRM },
  'platform:crm_link:read': { since: SNAPSHOT, reason: R.PLATFORM_CRM },
  'store:crm_campaigns:send': {
    since: SNAPSHOT,
    reason: R.CRM_CAMPAIGNS_SPEND_MONEY,
  },
  'store:integrations:api_keys': {
    since: SNAPSHOT,
    reason: R.API_KEYS_CREDENTIALS,
  },
  'store:integrations:mcp': {
    since: '2026-12-25',
    reason: R.EXTERNAL_AI_CONNECTION,
  },
  'store:integrations:mcp:manage': {
    since: '2026-12-25',
    reason: R.EXTERNAL_AI_CONNECTION,
  },
  'store:inventory:suppliers:create': {
    since: SNAPSHOT,
    reason: R.SUPPLIER_WRITES_ORG_ADMIN,
  },
  'store:inventory:suppliers:delete': {
    since: SNAPSHOT,
    reason: R.SUPPLIER_WRITES_ORG_ADMIN,
  },
  'store:inventory:suppliers:update': {
    since: SNAPSHOT,
    reason: R.SUPPLIER_WRITES_ORG_ADMIN,
  },
  'store:orders:seller:update': {
    since: '2026-12-17',
    reason: R.SELLER_CORRECTION_OWNER_ADMIN,
  },
  'store:attendance:configure': {
    since: '2026-12-24',
    reason: R.ATTENDANCE_OWNER_ADMIN,
  },
  'store:attendance:correct': {
    since: '2026-12-24',
    reason: R.ATTENDANCE_OWNER_ADMIN,
  },
  'store:attendance:read': {
    since: '2026-12-24',
    reason: R.ATTENDANCE_OWNER_ADMIN,
  },
  'store:security:read': {
    since: '2026-12-23',
    reason: R.STORE_SECURITY_OWNER_ADMIN,
  },
  'store:security:sessions:close': {
    since: '2026-12-23',
    reason: R.STORE_SECURITY_OWNER_ADMIN,
  },
  'store:trash:delete': { since: '2026-12-30', reason: R.TRASH_OWNER_ADMIN },
  'store:trash:read': { since: '2026-12-30', reason: R.TRASH_OWNER_ADMIN },
  'store:users:create': { since: SNAPSHOT, reason: R.STORE_USERS_OWNER_ADMIN },
  'store:users:read': { since: SNAPSHOT, reason: R.STORE_USERS_OWNER_ADMIN },
  'store:users:update': { since: SNAPSHOT, reason: R.STORE_USERS_OWNER_ADMIN },
  'store:work_groups:manage': {
    since: SNAPSHOT,
    reason: R.WORKFLOWS_DESIGN_OWNER_ADMIN,
  },
  'store:workflows:design': {
    since: SNAPSHOT,
    reason: R.WORKFLOWS_DESIGN_OWNER_ADMIN,
  },
  'store:workflows:manage': {
    since: SNAPSHOT,
    reason: R.WORKFLOWS_DESIGN_OWNER_ADMIN,
  },
  'super_admin.settings.sync_all': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:fiscal:identity:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:fiscal:identity:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:fiscal:invoicing': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:fiscal:invoicing:profiles:delete': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:fiscal:invoicing:profiles:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:fiscal:invoicing:profiles:set_default': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:fiscal:invoicing:profiles:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:fiscal:rules:manage:create': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:fiscal:rules:manage:update': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:invoicing:received:events:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:invoicing:received:events:suspend': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:invoicing:received:events:verify': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:loyalty:manage': {
    since: '2026-12-29',
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:messaging:prices:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:messaging:prices:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:notification_sounds:create': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:notification_sounds:delete': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:notification_sounds:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:notification_sounds:update': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:roles:create': { since: SNAPSHOT, reason: R.SUPERADMIN_PLATFORM },
  'superadmin:roles:delete': { since: SNAPSHOT, reason: R.SUPERADMIN_PLATFORM },
  'superadmin:roles:read': { since: SNAPSHOT, reason: R.SUPERADMIN_PLATFORM },
  'superadmin:roles:update': { since: SNAPSHOT, reason: R.SUPERADMIN_PLATFORM },
  'superadmin:social_sales:config:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:social_sales:config:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:stores:create': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:stores:delete': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:stores:read': { since: SNAPSHOT, reason: R.SUPERADMIN_PLATFORM },
  'superadmin:stores:update': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:events:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:fiscal:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:fiscal:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:gateway:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:gateway:test': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:gateway:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:partners:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:partners:update': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:payouts:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:payouts:update': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:plans:create': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:plans:delete': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:plans:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:plans:update': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:promotional:create': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:promotional:delete': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:promotional:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:promotional:update': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:subscriptions:update': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:system_payment_methods:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:system_payment_methods:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:tenants:dian:certificate:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:tenants:dian:promote': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:tenants:dian:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:tenants:dian:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:tenants:read': { since: SNAPSHOT, reason: R.SUPERADMIN_PLATFORM },
  'superadmin:tenants:resolutions:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:tenants:resolutions:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:tenants:settings:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:tenants:settings:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_PLATFORM,
  },
  'superadmin:users:read': { since: SNAPSHOT, reason: R.SUPERADMIN_PLATFORM },
  'superadmin:users:update': { since: SNAPSHOT, reason: R.SUPERADMIN_PLATFORM },
};

/** Permisos usados en `@Permissions` sin fila en el seed (deuda heredada). */
export const NOT_IN_SEED_ALLOWLIST: Record<string, AllowlistEntry> = {
  'superadmin:fiscal:accounting:create': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:accounting:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:accounting:update': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:close:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:close:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:dashboard:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:declarations:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:declarations:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:evidence:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:evidence:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:history:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:obligations:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:obligations:write': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:reports:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:fiscal:rules:read': {
    since: SNAPSHOT,
    reason: R.SUPERADMIN_NO_ROW,
  },
  'superadmin:read': { since: SNAPSHOT, reason: R.SUPERADMIN_NO_ROW },
  'superadmin:subscriptions': { since: SNAPSHOT, reason: R.SUPERADMIN_NO_ROW },
  'superadmin:write': { since: SNAPSHOT, reason: R.SUPERADMIN_NO_ROW },
};
