import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';

/**
 * permisos-roles F2 (12-dic-2026).
 *
 * Como cajero, empleado, supervisor, mesero, recepcionista, supervisor fiscal u
 * operario de planta, quiero que los módulos que mi panel me muestra por
 * defecto carguen sin 403, para hacer mi trabajo diario sin pedirle al dueño.
 *
 * Fija la matriz EXPLÍCITA de permisos agregados por rol (seed y migración
 * dicen lo mismo), que cada uno lo pide algún endpoint real, que la migración
 * solo inserta, y que lo de dinero, configuración o fiscal quedó fuera
 * («Para decidir»).
 */
const ADDED_F2: Record<string, string[]> = {
  cashier: ['store:quotations:read', 'store:quotations:read:one'],
  supervisor: [
    'store:customers:read',
    'store:dispatch_routes:read',
    'store:dispatch_routes:read:one',
    'store:layaway:read',
    'store:quotations:read',
    'store:quotations:read:one',
    'store:product_options:read',
    'store:tables:read',
    'store:table_sessions:read',
    'store:kds:read',
    'store:kitchen_fire:read',
    'store:kds_sessions:read',
    'store:menus:read',
    'store:settings:read',
    'store:business_hours:read',
  ],
  employee: [
    'store:settings:read',
    'store:inventory:stock_levels:read',
    'store:promotions:read',
    'store:product_options:read',
    'store:wallets:read',
    'store:customers:create',
    'store:reservations:create',
    'store:reservations:queue:read',
  ],
  waiter: [
    'store:menus:read',
    'store:kds:read',
    'store:kds_sessions:read',
    'store:categories:read',
    'store:brands:read',
    'store:product_options:read',
    'store:taxes:read',
    'store:promotions:read',
  ],
  receptionist: [
    'store:categories:read',
    'store:brands:read',
    'store:product_options:read',
    'store:taxes:read',
    'store:promotions:read',
  ],
  fiscal_supervisor: [
    'invoicing:read',
    'store:accounting:journal_entries:read',
    'store:accounting:chart_of_accounts:read',
    'store:accounting:fiscal_periods:read',
    'store:accounting:account_mappings:read',
    'store:accounting:reports:read',
    'store:accounts_receivable:read',
    'store:accounts_payable:read',
    'withholding:read',
    'store:exogenous:config:read',
    'taxes:ica:read',
    'store:payroll:settlements:read',
    'store:payroll:novelties:read',
    'store:payroll:settings:read',
    'organization:accounting:chart_of_accounts:read',
    'organization:accounting:journal_entries:read',
    'organization:accounting:fiscal_periods:read',
    'organization:accounting:account_mappings:read',
    'organization:exogenous:config:read',
    'organization:taxes:ica:read',
    'organization:payroll:settlements:read',
    'organization:payroll:novelties:read',
  ],
  plant_manager: ['store:products:read', 'store:inventory:locations:read'],
  production_planner: ['store:products:read', 'store:inventory:locations:read'],
  production_operator: ['store:products:read'],
};

/** «Para decidir»: dinero, precio, configuración o fiscal. Ningún rol los recibe aquí. */
const PENDING_DECISION: Record<string, string[]> = {
  cashier: [
    'store:quotations:create',
    'store:quotations:update',
    'store:quotations:convert',
    'invoicing:write',
    'store:price-tiers:read',
    'store:layaway:create',
  ],
  supervisor: [
    'store:pos:access',
    'store:price-tiers:read',
    'store:cash_registers:movements',
    // También protege exportaciones XLSX masivas de analítica.
    'store:analytics:read',
  ],
  employee: [
    'store:pos:access',
    'store:dispatch_notes:confirm',
    'store:dispatch_notes:deliver',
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
  ],
  receptionist: ['store:coupons:validate', 'store:price-tiers:read', 'store:settings:read'],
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
  ],
};

const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270313090000_role_permission_gaps_f2/migration.sql',
);

function decoratorSource(): string {
  const root = resolve(__dirname, '..', '..');
  const chunks: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (
        full.endsWith('.ts') &&
        !full.endsWith('.spec.ts') &&
        // La lista del recepcionista vive aquí: no cuenta como uso.
        !full.endsWith('lodging-roles.constant.ts')
      ) {
        chunks.push(readFileSync(full, 'utf8'));
      }
    }
  };
  walk(root);
  return chunks.join('\n');
}

interface Handler {
  verb: string;
  path: string;
  where: string;
  permissions: string[];
}

/**
 * Lists every controller handler with its HTTP verb, full path and effective
 * @Permissions (method-level, else class-level). Prettier-formatted source:
 * class members sit at two-space indent. String constants used in decorators
 * (`const X = 'store:...'`) are resolved.
 */
function controllerHandlers(): Handler[] {
  const root = resolve(__dirname, '..', '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (full.endsWith('.ts') && !full.endsWith('.spec.ts')) files.push(full);
    }
  };
  walk(root);

  // Constants are often file-local (`const READ = 'invoicing:read'`): resolve
  // in the file first, then globally only when the name is unambiguous.
  // `OBJ.KEY` resolves through `const OBJ = { KEY: '...' }`.
  const sources = new Map(files.map((f) => [f, readFileSync(f, 'utf8')]));
  const localConstants = (text: string) =>
    new Map([...text.matchAll(/const\s+([A-Z_][A-Z0-9_]*)\s*=\s*'([^']+)'/g)].map((m) => [m[1], m[2]]));
  const globalValues = new Map<string, Set<string>>();
  const remember = (name: string, value: string) =>
    globalValues.set(name, (globalValues.get(name) ?? new Set()).add(value));
  for (const text of sources.values()) {
    for (const [name, value] of localConstants(text)) remember(name, value);
    for (const m of text.matchAll(/const\s+([A-Z_][A-Z0-9_]*)\s*=\s*\{([^}]*)\}/g)) {
      for (const k of m[2].matchAll(/([A-Z_][A-Z0-9_]*)\s*:\s*'([^']+)'/g)) {
        remember(`${m[1]}.${k[1]}`, k[2]);
      }
    }
  }
  const permissionsIn = (text: string, local: Map<string, string>): string[] =>
    [...text.matchAll(/@Permissions\(([^)]*)\)/g)].flatMap((m) =>
      [...m[1].matchAll(/'([^']+)'|\b([A-Z_][A-Z0-9_]*(?:\.[A-Z_][A-Z0-9_]*)?)/g)].map((a) => {
        if (a[1]) return a[1];
        const global = globalValues.get(a[2]);
        return local.get(a[2]) ?? (global?.size === 1 ? [...global][0] : a[2]);
      }),
    );

  const handlers: Handler[] = [];
  for (const [file, text] of sources) {
    if (!file.endsWith('.controller.ts')) continue;
    // The controller class is the first `export class` after @Controller (a
    // DTO class may come before it).
    const controllerAt = text.indexOf('@Controller(');
    if (controllerAt < 0) continue;
    const classAt = text.indexOf('\nexport class ', controllerAt);
    if (classAt < 0) continue;
    const decoratorsAt = Math.max(text.lastIndexOf('\n}\n', controllerAt), 0);
    const base = text.slice(controllerAt).match(/^@Controller\(\s*'([^']*)'/)?.[1] ?? '';
    const local = localConstants(text);
    const classPermissions = permissionsIn(text.slice(decoratorsAt, classAt), local);
    for (const m of text.slice(classAt).matchAll(/^ {2}@(Get|Post|Put|Patch|Delete|Sse)\(\s*(?:'([^']*)')?/gm)) {
      const at = classAt + (m.index ?? 0);
      const start = Math.max(text.lastIndexOf('\n  }\n', at), classAt);
      const rest = text.slice(at);
      const signature = rest.search(/^ {2}(?!@)(?:public |private |protected )?(?:async )?[A-Za-z_]\w*\s*\(/m);
      const block = text.slice(start, signature < 0 ? undefined : at + signature);
      const own = permissionsIn(block, local);
      handlers.push({
        verb: m[1].toUpperCase(),
        path: [base, m[2] ?? ''].filter(Boolean).join('/'),
        where: `${file.slice(root.length + 1)}:${text.slice(0, at).split('\n').length}`,
        permissions: own.length ? own : classPermissions,
      });
    }
  }
  return handlers;
}

/** Rutas que no son una simple lectura en pantalla. */
const SENSITIVE_PATH = /(^|[/-])(export|download|generate|flat-file|xlsx|pdf)([/-]|$)/;
const isReadOnlyVerb = (verb: string) => verb === 'GET' || verb === 'SSE';

/**
 * H10: excepciones explícitas, una por handler (`permiso VERBO ruta`), con su
 * justificación. Cualquier handler no-GET o ruta export/download/generate/
 * flat-file/xlsx/pdf protegido por un permiso agregado y ausente de esta lista
 * hace fallar el spec: así un «read» que escribe o exporta no pasa en verde.
 */
const SIDE_EFFECT_EXCEPTIONS: Record<string, string> = {
  'invoicing:read GET store/invoicing/:id/pdf':
    'PDF de UNA factura ya emitida: genera y guarda el PDF la primera vez (S3 + invoices.pdf_url); no altera numeración, estado DIAN ni valores. El cajero lo tiene desde F1.',
  'invoicing:read GET store/invoicing/pdf-preview':
    'Vista previa del PDF de factura con datos de muestra; no persiste.',
  'invoicing:read GET v1/credit-notes/:id/pdf':
    'API pública v1 (@ApiKeyAuth, no sesión de rol): PDF de un documento.',
  'invoicing:read GET v1/invoices/:id/pdf':
    'API pública v1 (@ApiKeyAuth, no sesión de rol): PDF de un documento.',
  'invoicing:read GET v1/support-documents/:id/pdf':
    'API pública v1 (@ApiKeyAuth, no sesión de rol): PDF de un documento.',
  'invoicing:read POST store/print-formats/:formatType/preview':
    'Previsualiza el formato de impresión; no persiste ni toma consecutivo.',
  'invoicing:read POST store/print-formats/render':
    'Renderiza un documento para imprimir; solo lee (métrica Prometheus en memoria).',
  'store:settings:read POST store/print-formats/:formatType/preview':
    'Previsualiza el formato de impresión; no persiste ni toma consecutivo.',
  'store:settings:read POST store/print-formats/render':
    'Renderiza un documento para imprimir; solo lee (métrica Prometheus en memoria).',
  'store:settings:read POST store/email-templates/:eventType/preview':
    'Renderiza el correo con variables de muestra; no persiste.',
  'taxes:ica:read POST store/taxes/ica/calculate':
    'Calculadora de ICA: devuelve el valor, no persiste.',
  'organization:taxes:ica:read POST organization/taxes/ica/calculate':
    'Calculadora de ICA: devuelve el valor, no persiste.',
  'withholding:read POST store/withholding-tax/calculate':
    'Calculadora de retención: devuelve el valor, no persiste.',
  'withholding:read POST store/withholding-tax/preview':
    'Retención del carrito del POS: solo calcula, no persiste.',
  // withholding:read también abre GET store/withholding-tax/certificates/employee/
  // :employeeId (Formulario 220 por empleado, con salario y deducciones). No
  // figura aquí porque es un GET sin palabra clave (H10 no lo marca); queda
  // declarado en el seed y en el PR para que Rafael lo confirme.
  'withholding:read GET store/withholding-tax/orders/:orderId/certificate/:fileId/download':
    'Descarga UN certificado de retención recibido de una orden; solo lee.',
  'store:accounting:reports:read GET store/vex-fiscal-log/export':
    'H3: lectura fiscal propia del rol. XLSX de la bitácora fiscal de Vex (usuario, acción, antes/después); no escribe. Confirmación de Rafael «Para decidir».',
  'store:accounts_payable:read POST store/accounts-payable/sweep-due':
    'Defecto previo (ticket H7): reemite avisos de vencimiento; no devuelve datos ni toca dinero.',
  'store:kitchen_fire:read POST store/kitchen-fire/preview':
    'H4: previewFire solo lee (prepareFireContext); no dispara a cocina ni persiste.',
  'store:brands:read POST store/brands/:id/products/preview':
    'Vista previa de asignación de productos a una marca; no persiste.',
  'store:promotions:read POST store/promotions/validate-code':
    'Valida un código promocional contra el carrito; no lo consume ni persiste.',
  'store:products:read POST store/products/search-selections':
    'Registra la selección de búsqueda del POS (telemetría de ranking pos_search_selections), no datos de negocio.',
  'store:products:read GET store/products/bulk/export':
    'Ticket H11: exporta el catálogo con costos; los roles de planta ya ven el costo en la fórmula.',
  'store:products:read GET store/record-documents/product/:id/files/:fileId/download':
    'Descarga UN adjunto de un producto; solo lee.',
  'store:customers:read GET store/record-documents/customer/:id/files/:fileId/download':
    'Descarga UN adjunto de un cliente; solo lee. Cajero y empleado ya lo tenían.',
  'store:customers:read POST store/customers/crm/segments/preview':
    'Cuenta los clientes de un filtro; no guarda el segmento.',
  'store:customers:read POST store/customer-queue/:id/select':
    'Ticket H6: operar la cola usa customers:read (customer_queue:manage sin uso). Cajero y empleado ya lo tenían.',
  'store:customers:read POST store/customer-queue/:id/release':
    'Ticket H6: operar la cola usa customers:read. Cajero y empleado ya lo tenían.',
  'store:customers:read POST store/customer-queue/:id/consume':
    'Ticket H6: operar la cola usa customers:read. Cajero y empleado ya lo tenían.',
  'store:customers:read DELETE store/customer-queue/:id':
    'Ticket H6: operar la cola usa customers:read. Cajero y empleado ya lo tenían.',
  'store:dispatch_routes:read:one POST store/dispatch-routes/:id/tracking/positions':
    'Ticket H6: el servicio exige ser el conductor asignado (route-tracking.service.ts).',
  'store:customers:create POST store/customers':
    'Escritura deliberada: el empleado crea clientes (Nuevo cliente).',
  'store:customers:create POST store/customers/resolve':
    'Escritura deliberada: busca o crea el cliente al cobrar.',
  'store:customers:create GET store/customers/bulk/template/download':
    'Plantilla vacía de carga masiva; sin datos.',
  'store:customers:create POST store/customers/bulk/upload':
    'Ticket H5: carga masiva va con customers:create (cajero y mesero ya lo tenían).',
  'store:customers:create POST store/customers/bulk/jobs':
    'Ticket H5: carga masiva va con customers:create (cajero y mesero ya lo tenían).',
  'store:customers:create POST store/bulk-import/customers/dry-run':
    'Ticket H5: importación masiva va con customers:create (cajero y mesero ya lo tenían).',
  'store:customers:create POST store/bulk-import/customers/apply':
    'Ticket H5: importación masiva va con customers:create (cajero y mesero ya lo tenían).',
  'store:customers:create POST store/customers/ai-import/analyze':
    'Ticket H5: importación con IA va con customers:create (cajero y mesero ya lo tenían).',
  'store:customers:create POST store/customers/ai-import/async':
    'Ticket H5: importación con IA va con customers:create (cajero y mesero ya lo tenían).',
  'store:customers:create POST store/customers/ai-import/commit':
    'Ticket H5: importación con IA va con customers:create (cajero y mesero ya lo tenían).',
  'store:reservations:create POST store/reservations':
    'Escritura deliberada: el empleado agenda reservas.',
  'store:reservations:create POST store/reservations/series':
    'Escritura deliberada: el empleado agenda reservas recurrentes.',
};

function sideEffectHandlers(matrix: Record<string, string[]>): string[] {
  const added = new Set(Object.values(matrix).flat());
  return controllerHandlers()
    .filter((h) => !isReadOnlyVerb(h.verb) || SENSITIVE_PATH.test(h.path))
    .flatMap((h) =>
      [...new Set(h.permissions)]
        .filter((perm) => added.has(perm))
        .map((perm) => `${perm} ${h.verb} ${h.path}`),
    );
}

describe('permisos-roles F2 · matriz de permisos agregados por rol', () => {
  let held: Record<string, string[]>;

  beforeAll(async () => {
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
    held = Object.fromEntries(
      Object.keys({ ...ADDED_F2, ...PENDING_DECISION }).map((role) => [
        role,
        fake.permissionNamesOf(role),
      ]),
    );
  });

  const addedCases = Object.entries(ADDED_F2).flatMap(([role, names]) =>
    names.map((name) => [role, name] as const),
  );
  const pendingCases = Object.entries(PENDING_DECISION).flatMap(([role, names]) =>
    names.map((name) => [role, name] as const),
  );

  it.each(addedCases)('el seed da al rol %s el permiso %s', (role, name) => {
    expect(held[role]).toContain(name);
  });

  it.each(pendingCases)('el seed NO da al rol %s el permiso %s (Para decidir)', (role, name) => {
    expect(held[role]).not.toContain(name);
  });

  it('cada permiso agregado lo pide algún endpoint real (@Permissions)', () => {
    const source = decoratorSource();
    const unused = [...new Set(Object.values(ADDED_F2).flat())].filter(
      (name) => !source.includes(`'${name}'`),
    );
    expect(unused).toEqual([]);
  });

  it('ningún permiso agregado abre escrituras o descargas fuera de la lista de excepciones (H10)', () => {
    const offenders = [...new Set(sideEffectHandlers(ADDED_F2))]
      .filter((key) => !(key in SIDE_EFFECT_EXCEPTIONS))
      .sort();
    expect(offenders).toEqual([]);
  });

  it('cada excepción de H10 corresponde a un handler real y tiene justificación', () => {
    const live = new Set(sideEffectHandlers(ADDED_F2));
    for (const [key, why] of Object.entries(SIDE_EFFECT_EXCEPTIONS)) {
      expect({ key, live: live.has(key) }).toEqual({ key, live: true });
      expect(why.trim().length).toBeGreaterThan(10);
    }
  });

  it('la migración da exactamente la matriz, solo a roles de sistema y solo con INSERT', () => {
    const executable = readFileSync(MIGRATION, 'utf8').replace(/--[^\n]*/g, '');
    const pairs = [...executable.matchAll(/\('([a-z_]+)', '([^']+)'\)/g)]
      .map((m) => `${m[1]} ${m[2]}`)
      .sort();
    const expected = Object.entries(ADDED_F2)
      .flatMap(([role, names]) => names.map((name) => `${role} ${name}`))
      .sort();

    expect(pairs).toEqual(expected);
    expect(pairs).toHaveLength(65);
    expect(executable).toContain(`r."organization_id" IS NULL`);
    expect(executable).toContain('ON CONFLICT ("role_id", "permission_id") DO NOTHING');
    expect(executable).toContain(`SET LOCAL lock_timeout = '5s'`);
    expect(executable).not.toMatch(/\b(DELETE|UPDATE|TRUNCATE|DROP)\b/i);
  });

  it('el encabezado de la migración declara DATA IMPACT', () => {
    expect(readFileSync(MIGRATION, 'utf8')).toMatch(/-- DATA IMPACT:/);
  });
});
