import {
  AIToolRegistry,
  fiscalResponsibilityProblem,
  stampFiscalResponsibility,
} from './ai-tool-registry';
import type { RegisteredTool } from './interfaces/tool.interface';
import { CatalogTool, collectToolCatalog } from './tool-catalog.test-helper';

/**
 * FV0 · TV0.1 (R1, R3, A5 · RV0.1, RV0.4) — red de cobertura de
 * `fiscalResponsibility`.
 *
 * Toda escritura fiscal o contable declara quién responde por ella, para que
 * la tarjeta de confirmación muestre el aviso (reforzado en `strict`).
 *
 * La red recorre el catálogo REAL: `collectToolCatalog()` descubre toda fábrica
 * `create*Tools` bajo `src/`, no una lista escrita a mano. Una herramienta
 * nueva sin declarar rompe este spec si:
 *  - escribe en un dominio contable o fiscal (en cualquier fábrica);
 *  - tiene nombre fiscal o contable (en cualquier dominio);
 *  - vive en una fábrica fiscal;
 *  - vive en una fábrica que escribe y nadie clasificó todavía.
 */

/** Dominios contables: aviso base (`standard`). */
const ACCOUNTING_DOMAINS = [
  'accounting',
  'finance-ops',
  'receivables-payables',
  'payroll',
];
/** Dominios fiscales: aviso reforzado (`strict`). */
const FISCAL_DOMAINS = ['fiscal', 'invoicing', 'withholding'];

/** Escrituras fiscales que viven fuera de los dominios fiscales. */
const FISCAL_TOOLS_ELSEWHERE = ['update_fiscal_data', 'start_fiscal_wizard'];

/** Nombre fiscal o contable en cualquier dominio (red por nombre). */
const FISCAL_NAME_PATTERN =
  /dian|fiscal|declaration|exogenous|journal|puc_|account_mapping|tax_|payroll|withholding|retenc|retention|invoice|settlement|depreciation|cost_center|accounting/;

/** Emisión o envío ante la DIAN (N3): siempre `strict` e irreversible. */
const DIAN_EMISSION_PATTERN = /dian|send_invoice|accept_invoice|submit_|declaration_submitted/;

/**
 * Clasificación OBLIGATORIA de toda fábrica que registra escrituras
 * (ruta relativa a `src/`):
 *  - `fiscal`: cada escritura declara su responsabilidad.
 *  - `mixed`: solo las escrituras de `FISCAL_TOOLS_ELSEWHERE` la declaran.
 *  - `operation`: operación del negocio; su contabilidad es automática y
 *    ninguna escritura declara responsabilidad.
 * Una fábrica nueva con escrituras que no esté aquí rompe el spec.
 */
type FactoryClass = 'fiscal' | 'mixed' | 'operation';
const FACTORY_CLASSES: Record<string, FactoryClass> = {
  // Fiscal y contable
  'ai-engine/tools/domains/accounting.tools.ts': 'fiscal',
  'ai-engine/tools/domains/finance-ops.tools.ts': 'fiscal',
  // Presupuestos y categorías de activos fijos.
  'ai-engine/tools/domains/accounting-lists.tools.ts': 'fiscal',
  'ai-engine/tools/domains/fiscal.tools.ts': 'fiscal',
  'ai-engine/tools/domains/product-taxes.tools.ts': 'fiscal',
  // FV1 · TV1: obligaciones, impuestos y asistente fiscal.
  'ai-engine/tools/domains/fiscal-vex.tools.ts': 'fiscal',
  // FV5 · TV5: formatos y exógena.
  'ai-engine/tools/domains/exogenous-vex.tools.ts': 'fiscal',
  // FV7 · TV7: Vex en el cierre de año.
  'ai-engine/tools/domains/year-end-close-vex.tools.ts': 'fiscal',
  // FV8 · TV8: importación general fiscal (asientos y saldos iniciales).
  'ai-engine/tools/domains/fiscal-import-vex.tools.ts': 'fiscal',
  'ai-engine/tools/domains/invoicing.tools.ts': 'fiscal',
  'ai-engine/tools/domains/support-document.tool.ts': 'fiscal',
  'ai-engine/tools/domains/payroll.tools.ts': 'fiscal',
  // FV3 · TV3: Vex en nómina.
  'ai-engine/tools/domains/payroll-vex.tools.ts': 'fiscal',
  // FV6 fix1: crear y editar centros de costo (clasifican la causación de nómina)
  'ai-engine/tools/domains/cost-center-vex.tools.ts': 'fiscal',
  'ai-engine/tools/domains/receivables-payables.tools.ts': 'fiscal',
  // FV4 · TV4: cartera (edades, estado de cuenta, acuerdo y castigo).
  'ai-engine/tools/domains/receivables-vex.tools.ts': 'fiscal',
  'ai-engine/tools/domains/withholding.tools.ts': 'fiscal',
  // Datos fiscales de la tienda junto a roles y permisos
  'ai-engine/tools/domains/settings-admin.tools.ts': 'mixed',
  // Operación (la contabilidad la generan los eventos, no la herramienta).
  // El puente HTTP no declara: `write_endpoint` sobre una ruta fiscal o
  // contable siempre reconfirma por su ruta (`PlanApprovalService`).
  'ai-engine/tools/bridge/api-bridge.tools.ts': 'operation',
  'ai-engine/tools/domains/bulk-purchase-orders.tools.ts': 'operation',
  'ai-engine/tools/domains/bulk-recipes.tools.ts': 'operation',
  'ai-engine/tools/domains/capability-request.tools.ts': 'operation',
  'ai-engine/tools/domains/cash-register.tools.ts': 'operation',
  'ai-engine/tools/domains/catalog-taxonomy.tools.ts': 'operation',
  'ai-engine/tools/domains/crm-customers.tools.ts': 'operation',
  'ai-engine/tools/domains/crm-pipeline.tools.ts': 'operation',
  'ai-engine/tools/domains/crm-segments.tools.ts': 'operation',
  'ai-engine/tools/domains/crm-tags.tools.ts': 'operation',
  'ai-engine/tools/domains/crm-tasks-campaigns.tools.ts': 'operation',
  'ai-engine/tools/domains/dispatch.tools.ts': 'operation',
  'ai-engine/tools/domains/documents.tools.ts': 'operation',
  'ai-engine/tools/domains/expenses.tools.ts': 'operation',
  // El Importador desde el chat: `import_confirm` no confirma inventario,
  // contabilidad ni datos leídos con IA; esos llevan a la pantalla.
  'ai-engine/tools/domains/import.tools.ts': 'operation',
  'ai-engine/tools/domains/inventory-transfers.tools.ts': 'operation',
  'ai-engine/tools/domains/inventory.tools.ts': 'operation',
  'ai-engine/tools/domains/stock-adjust.tools.ts': 'operation',
  'ai-engine/tools/domains/kitchen.tools.ts': 'operation',
  'ai-engine/tools/domains/lodging.tools.ts': 'operation',
  // Tarjeta de fidelidad: reglas, sellos y campaña en borrador; no factura ni declara.
  'ai-engine/tools/domains/loyalty.tools.ts': 'operation',
  'ai-engine/tools/domains/loyalty-campaign.tools.ts': 'operation',
  'ai-engine/tools/domains/marketing.tools.ts': 'operation',
  'ai-engine/tools/domains/memberships.tools.ts': 'operation',
  'ai-engine/tools/domains/menus.tools.ts': 'operation',
  'ai-engine/tools/domains/notifications.tools.ts': 'operation',
  'ai-engine/tools/domains/orders.tools.ts': 'operation',
  'ai-engine/tools/domains/payment-check.tools.ts': 'operation',
  'ai-engine/tools/domains/payments.tools.ts': 'operation',
  'ai-engine/tools/domains/pricing.tools.ts': 'operation',
  'ai-engine/tools/domains/products.tools.ts': 'operation',
  'ai-engine/tools/domains/purchasing.tools.ts': 'operation',
  'ai-engine/tools/domains/quotations.tools.ts': 'operation',
  'ai-engine/tools/domains/reminders.tools.ts': 'operation',
  'ai-engine/tools/domains/reservations.tools.ts': 'operation',
  'ai-engine/tools/domains/return-decision.tool.ts': 'operation',
  'ai-engine/tools/domains/returns.tools.ts': 'operation',
  'ai-engine/tools/domains/services.tools.ts': 'operation',
  'ai-engine/tools/domains/set-prices.tools.ts': 'operation',
  'ai-engine/tools/domains/shipping.tools.ts': 'operation',
  // Listas de la tienda: categorías de gasto, cajas, habitaciones, estaciones…
  'ai-engine/tools/domains/lodging-lists.tools.ts': 'operation',
  'ai-engine/tools/domains/store-lists.tools.ts': 'operation',
  'ai-engine/tools/domains/venue-lists.tools.ts': 'operation',
  'ai-engine/tools/domains/store-users.tools.ts': 'operation',
  'ai-engine/tools/domains/subscriptions.tools.ts': 'operation',
  'ai-engine/tools/domains/suppliers.tools.ts': 'operation',
  'ai-engine/tools/domains/tables.tools.ts': 'operation',
  'ai-engine/tools/domains/variants.tools.ts': 'operation',
  'ai-engine/tools/domains/workflows.tools.ts': 'operation',
  // `upsert_customer` guarda el régimen y la calidad de agente retenedor del
  // CLIENTE (dato del tercero, igual que la pantalla de clientes); no toca la
  // identidad fiscal ni los libros de la tienda.
  'ai-engine/tools/domains/writes.tools.ts': 'operation',
};

/**
 * Inventario fijado (entregable FV0): herramienta → responsabilidad. Quitar o
 * cambiar una marca, o añadir una escritura fiscal sin sumarla aquí, rompe el
 * spec y obliga a revisar el aviso.
 */
const INVENTORY: Record<string, 'standard' | 'strict'> = {
  // Impuestos de los productos (QUI-1209)
  assign_product_taxes: 'strict',
  revert_product_tax_changes: 'strict',
  // Contabilidad
  create_journal_entry: 'standard',
  post_journal_entry: 'standard',
  void_journal_entry: 'standard',
  create_fiscal_period: 'standard',
  close_fiscal_period: 'standard',
  create_puc_account: 'standard',
  update_puc_account: 'standard',
  update_account_mapping: 'standard',
  save_budgets: 'standard',
  save_fixed_asset_categories: 'standard',
  reset_account_mappings: 'standard',
  retry_entry_failure: 'standard',
  // FV8 · TV8: importar asientos o saldos iniciales (quedan en borrador)
  apply_fiscal_import: 'standard',
  // Operaciones financieras
  run_depreciation: 'standard',
  auto_match_bank: 'standard',
  // Cartera y cuentas por pagar
  collect_receivable: 'standard',
  pay_payable: 'standard',
  // FV4 · TV4: cartera
  update_customer_collection_profile: 'standard',
  create_payment_agreement: 'standard',
  write_off_receivable: 'standard',
  // FV6 fix1 · centros de costo por tienda (contables)
  create_cost_center: 'standard',
  update_cost_center: 'standard',
  // FV7 · TV7: cerrar y reabrir el ejercicio (irreversibles, de a uno)
  execute_year_end_close: 'strict',
  reopen_fiscal_period: 'strict',
  // Nómina
  calculate_payroll: 'standard',
  approve_payroll: 'standard',
  pay_payroll: 'standard',
  send_payroll_dian: 'strict',
  create_payroll_novelty: 'standard',
  approve_advance: 'standard',
  calculate_settlement: 'standard',
  approve_settlement: 'standard',
  pay_settlement: 'standard',
  // FV3 · TV3: alta de empleado y nómina en borrador (contables)
  create_employee: 'standard',
  create_payroll_run: 'standard',
  // FV3 · TV3: retención en la fuente laboral y aportes (fiscales)
  update_employee_fiscal_profile: 'strict',
  update_payroll_settings: 'strict',
  // Obligaciones y declaraciones
  generate_fiscal_obligations: 'strict',
  create_declaration_draft: 'strict',
  recalculate_declaration: 'strict',
  approve_declaration: 'strict',
  mark_declaration_submitted: 'strict',
  run_close_checks: 'strict',
  close_fiscal_session: 'strict',
  // FV1 · TV1: pago o evidencia de una obligación (irreversible)
  record_fiscal_payment_or_evidence: 'strict',
  // Facturación electrónica
  validate_invoice: 'strict',
  send_invoice_dian: 'strict',
  accept_invoice: 'strict',
  create_invoice_from_order: 'strict',
  create_support_document: 'strict',
  promote_dian_to_production: 'strict',
  upload_dian_certificate: 'strict',
  // Retenciones y exógena
  generate_exogenous_report: 'strict',
  submit_exogenous_report: 'strict',
  create_tax_category: 'strict',
  update_tax_category: 'strict',
  // FV1 · TV1: conceptos de retención y reteICA (reversible)
  configure_withholding_and_ica: 'strict',
  configure_exogenous_mapping: 'strict',
  // Datos fiscales de la tienda (Q25/DT-58: migrar el alcance fiscal ya no
  // es una escritura de Vex; es del panel de la organización)
  update_fiscal_data: 'strict',
  start_fiscal_wizard: 'strict',
};

const isWrite = (t: RegisteredTool) =>
  t.requiresConfirmation === true && t.readOnly !== true && t.clientSide !== true;

const fileOf = (source: string) => source.split('#')[0];

/**
 * Escrituras fiscales o contables sin la marca, y fábricas con escrituras sin
 * clasificar. Vacío = la red está completa.
 */
function coverageViolations(
  catalog: CatalogTool[],
  classes: Record<string, FactoryClass>,
): string[] {
  const out = new Set<string>();
  for (const { tool, source } of catalog) {
    if (!isWrite(tool)) continue;
    const file = fileOf(source);
    const where = `${file}: ${tool.domain}/${tool.name}`;
    const declared = tool.fiscalResponsibility;
    const cls = classes[file];
    if (!cls) out.add(`fábrica sin clasificar en FACTORY_CLASSES: ${file}`);
    if (ACCOUNTING_DOMAINS.includes(tool.domain) && !declared)
      out.add(`dominio contable sin declarar: ${where}`);
    if (FISCAL_DOMAINS.includes(tool.domain) && declared !== 'strict')
      out.add(`dominio fiscal sin strict: ${where}`);
    if (FISCAL_NAME_PATTERN.test(tool.name) && !declared)
      out.add(`nombre fiscal sin declarar: ${where}`);
    if (cls === 'fiscal' && !declared)
      out.add(`fábrica fiscal sin declarar: ${where}`);
    if (cls === 'mixed' && FISCAL_TOOLS_ELSEWHERE.includes(tool.name) && !declared)
      out.add(`dato fiscal sin declarar: ${where}`);
    if (cls === 'operation' && declared)
      out.add(`fábrica de operación con marca (clasifícala): ${where}`);
  }
  return [...out].sort();
}

const CATALOG = collectToolCatalog();

function buildRegistry(): AIToolRegistry {
  const registry = new AIToolRegistry({} as any);
  registry.registerMany(CATALOG.map(({ tool }) => tool));
  return registry;
}

describe('fiscal-responsibility-coverage · TV0.1', () => {
  const registry = buildRegistry();
  const writes = registry.getAll().filter(isWrite);

  it('recorre el catálogo real, no una lista fija (más fábricas que las 17 de antes)', () => {
    const factories = new Set(CATALOG.map(({ source }) => fileOf(source)));
    expect(factories.size).toBeGreaterThan(60);
    expect(writes.length).toBeGreaterThan(100);
  });

  it('ninguna escritura fiscal o contable queda sin declarar y toda fábrica con escrituras está clasificada', () => {
    expect(coverageViolations(CATALOG, FACTORY_CLASSES)).toEqual([]);
  });

  it('FACTORY_CLASSES no guarda fábricas que ya no existen o no escriben', () => {
    const writing = new Set(
      CATALOG.filter(({ tool }) => isWrite(tool)).map(({ source }) => fileOf(source)),
    );
    expect(Object.keys(FACTORY_CLASSES).filter((f) => !writing.has(f))).toEqual([]);
  });

  describe('la red detecta una herramienta nueva sin declarar', () => {
    const write = (over: Partial<RegisteredTool>): RegisteredTool => ({
      name: 'x',
      domain: 'products',
      description: 'x',
      parameters: { type: 'object', properties: {} },
      requiredPermissions: ['p'],
      requiresConfirmation: true,
      ...over,
    });
    const withExtra = (tool: RegisteredTool, file: string) =>
      coverageViolations(
        [...CATALOG, { tool, source: `${file}#createXTools` }],
        FACTORY_CLASSES,
      );

    it('create_cost_center (dominio accounting) en una fábrica nueva', () => {
      expect(
        withExtra(
          write({ name: 'create_cost_center', domain: 'accounting' }),
          'ai-engine/tools/domains/cost-centers.tools.ts',
        ),
      ).toEqual([
        'dominio contable sin declarar: ai-engine/tools/domains/cost-centers.tools.ts: accounting/create_cost_center',
        'fábrica sin clasificar en FACTORY_CLASSES: ai-engine/tools/domains/cost-centers.tools.ts',
        'nombre fiscal sin declarar: ai-engine/tools/domains/cost-centers.tools.ts: accounting/create_cost_center',
      ]);
    });

    it('set_supplier_retention (dominio inventory) en una fábrica de operación', () => {
      expect(
        withExtra(
          write({ name: 'set_supplier_retention', domain: 'inventory' }),
          'ai-engine/tools/domains/suppliers.tools.ts',
        ),
      ).toEqual([
        'nombre fiscal sin declarar: ai-engine/tools/domains/suppliers.tools.ts: inventory/set_supplier_retention',
      ]);
    });

    it('una escritura sin nombre fiscal dentro de una fábrica fiscal', () => {
      expect(
        withExtra(
          write({ name: 'approve_bonus', domain: 'staff' }),
          'ai-engine/tools/domains/payroll.tools.ts',
        ),
      ).toEqual([
        'fábrica fiscal sin declarar: ai-engine/tools/domains/payroll.tools.ts: staff/approve_bonus',
      ]);
    });

    it('cualquier escritura en una fábrica que nadie clasificó', () => {
      expect(
        withExtra(write({ name: 'save_thing' }), 'domains/store/new/new.tools.ts'),
      ).toEqual(['fábrica sin clasificar en FACTORY_CLASSES: domains/store/new/new.tools.ts']);
    });

    it('las lecturas no cuentan', () => {
      expect(
        withExtra(
          write({ name: 'get_cost_center', domain: 'accounting', readOnly: true, requiresConfirmation: undefined }),
          'ai-engine/tools/domains/cost-centers.tools.ts',
        ),
      ).toEqual([]);
    });
  });

  it.each(FISCAL_TOOLS_ELSEWHERE)(
    '%s (datos fiscales fuera del dominio fiscal) declara strict e irreversible',
    (name) => {
      const tool = registry.get(name);
      expect(tool?.fiscalResponsibility).toBe('strict');
      expect(tool?.irreversible).toBe(true);
    },
  );

  it('toda emisión o envío ante la DIAN (N3) es strict e irreversible', () => {
    const emissions = writes.filter((t) => DIAN_EMISSION_PATTERN.test(t.name));
    expect(emissions.map((t) => t.name).sort()).toEqual(
      [
        'accept_invoice',
        'mark_declaration_submitted',
        'promote_dian_to_production',
        'send_invoice_dian',
        'send_payroll_dian',
        'submit_exogenous_report',
        'upload_dian_certificate',
      ].sort(),
    );
    const violators = emissions
      .filter((t) => t.fiscalResponsibility !== 'strict' || t.irreversible !== true)
      .map((t) => t.name);
    expect(violators).toEqual([]);
  });

  it('el inventario fijado coincide exactamente con lo declarado', () => {
    const declared = Object.fromEntries(
      registry
        .getAll()
        .filter((t) => t.fiscalResponsibility)
        .map((t) => [t.name, t.fiscalResponsibility]),
    );
    expect(declared).toEqual(INVENTORY);
  });

  it('ninguna lectura o exportación declara responsabilidad (R8: sin aviso en consultas)', () => {
    const reads = registry
      .getAll()
      .filter((t) => t.readOnly === true && t.fiscalResponsibility);
    expect(reads.map((t) => t.name)).toEqual([]);
  });

  it('migrate_fiscal_scope ya no escribe (Q25/DT-58): es lectura que orienta al panel de la organización', () => {
    const tool = registry.get('migrate_fiscal_scope');
    expect(tool?.readOnly).toBe(true);
    expect(tool?.requiresConfirmation).toBeUndefined();
    expect(tool?.fiscalResponsibility).toBeUndefined();
  });

  describe('las cinco contradicciones del inventario, corregidas', () => {
    it('export_payroll_ach es lectura y ya no se marca irreversible', () => {
      const tool = registry.get('export_payroll_ach');
      expect(tool?.readOnly).toBe(true);
      expect(tool?.irreversible).not.toBe(true);
    });

    it.each([
      'update_fiscal_data',
      'start_fiscal_wizard',
      'reset_account_mappings',
    ])('%s porta irreversible: true (nunca entra a un lote)', (name) => {
      expect(registry.get(name)?.irreversible).toBe(true);
    });
  });
});

describe('fiscal-responsibility · contrato del registro', () => {
  const base: RegisteredTool = {
    name: 'fake_fiscal_write',
    domain: 'fiscal',
    description: 'x',
    parameters: { type: 'object', properties: {} },
    requiredPermissions: ['p'],
    requiresConfirmation: true,
    fiscalResponsibility: 'strict',
  };

  it('rechaza registrar una lectura con fiscalResponsibility', () => {
    const registry = new AIToolRegistry({} as any);
    expect(() =>
      registry.register({ ...base, requiresConfirmation: false, readOnly: true }),
    ).toThrow(/only valid on a confirmed write/);
  });

  it('rechaza un valor desconocido', () => {
    expect(
      fiscalResponsibilityProblem({ ...base, fiscalResponsibility: 'x' as any }),
    ).toMatch(/unknown fiscalResponsibility/);
  });

  it('la vista previa lleva la marca de la herramienta, no la que diga la vista previa', () => {
    const preview = { status: 'ok' as const, target: 'Factura FE-10', changes: [] };
    expect(stampFiscalResponsibility(base, preview).fiscalResponsibility).toBe(
      'strict',
    );
    const { fiscalResponsibility: _drop, ...undeclared } = base;
    expect(
      stampFiscalResponsibility(undeclared, {
        ...preview,
        fiscalResponsibility: 'strict',
      }).fiscalResponsibility,
    ).toBeUndefined();
  });

  const ctx = {
    user_id: 3,
    store_id: 1,
    organization_id: 2,
    permissions: ['p'],
    roles: ['owner'],
    is_owner: true,
    is_super_admin: false,
  };
  const scope = <T>(work: () => T) =>
    require('../../common/context/request-context.service').RequestContextService.runIsolated(
      ctx,
      work,
    );
  function fiscalRegistry() {
    const confirmations = {
      issue: jest.fn().mockResolvedValue('tok'),
      redeem: jest.fn().mockResolvedValue('ok'),
    };
    const registry = new AIToolRegistry(confirmations as any);
    registry.register({
      ...base,
      preview: async () => ({
        status: 'ok',
        target: 'Factura FE-10',
        changes: [],
      }),
      handler: jest.fn().mockResolvedValue('ok'),
    });
    return registry;
  }

  it('la propuesta (AI_AGENT_005) de una escritura fiscal entrega la vista previa con la marca', () =>
    scope(async () => {
      const error: any = await fiscalRegistry()
        .executeTool('fake_fiscal_write', {})
        .catch((e) => e);
      expect(error?.errorCode).toBe('AI_AGENT_005');
      expect(JSON.stringify(error.getResponse())).toContain(
        '"fiscalResponsibility":"strict"',
      );
    }));

  it('previewForConsent (lote) entrega la vista previa con la marca', () =>
    scope(async () => {
      const consent = await fiscalRegistry().previewForConsent(
        'fake_fiscal_write',
        {},
      );
      expect(consent.preview.fiscalResponsibility).toBe('strict');
    }));
});

describe('fiscal-responsibility-coverage · FV1 (TV1) en el catálogo real', () => {
  const registry = buildRegistry();

  it('las cuatro herramientas de FV1 están en el catálogo con su contrato', () => {
    const pending = registry.get('get_fiscal_overview');
    const diagnose = registry.get('diagnose_tax_obligations_by_regime');
    const configure = registry.get('configure_withholding_and_ica');
    const record = registry.get('record_fiscal_payment_or_evidence');

    // Consultas (N0): sin confirmación ni aviso (R8).
    for (const read of [pending, diagnose]) {
      expect(read?.readOnly).toBe(true);
      expect(read?.requiresConfirmation).toBeUndefined();
      expect(read?.fiscalResponsibility).toBeUndefined();
    }
    // Retenciones e ICA (N1): fiscal, reversible.
    expect(configure?.requiresConfirmation).toBe(true);
    expect(configure?.fiscalResponsibility).toBe('strict');
    expect(configure?.irreversible).toBeUndefined();
    // Pago o evidencia (N2): fiscal e irreversible.
    expect(record?.requiresConfirmation).toBe(true);
    expect(record?.fiscalResponsibility).toBe('strict');
    expect(record?.irreversible).toBe(true);
  });

  it('toda emisión existente (facturar, enviar, aceptar o rechazar, nómina) es irreversible: nunca entra a un lote', () => {
    const emissions = [
      'create_invoice_from_order',
      'send_invoice_dian',
      'accept_invoice',
      'send_payroll_dian',
    ];
    expect(
      emissions.filter((name) => registry.get(name)?.irreversible !== true),
    ).toEqual([]);
    expect(
      emissions.filter((name) => registry.get(name)?.fiscalResponsibility !== 'strict'),
    ).toEqual([]);
  });
});

describe('fiscal-responsibility-coverage · FV2 (TV2) en el catálogo real', () => {
  const registry = buildRegistry();

  it('trazabilidad, libro auxiliar y exportaciones son consultas: sin tarjeta ni aviso (R8)', () => {
    for (const name of [
      'get_journal_entry',
      'find_journal_entries_by_source',
      'get_subsidiary_ledger',
      'export_journal_entries',
      'export_subsidiary_ledger',
      'export_report',
    ]) {
      const tool = registry.get(name);
      expect(tool?.readOnly).toBe(true);
      expect(tool?.requiresConfirmation).toBeUndefined();
      expect(tool?.fiscalResponsibility).toBeUndefined();
    }
  });

  it('anular un asiento: contable, irreversible (nunca en lote) y con motivo', () => {
    const tool = registry.get('void_journal_entry');
    expect(tool?.requiresConfirmation).toBe(true);
    expect(tool?.fiscalResponsibility).toBe('standard');
    expect(tool?.irreversible).toBe(true);
    expect(tool?.parameters.required).toContain('reason');
  });
});

describe('fiscal-responsibility-coverage · FV3 (TV3) en el catálogo real', () => {
  const registry = buildRegistry();

  it('las siete herramientas de nómina de FV3 están en el catálogo con su contrato', () => {
    // Consultas y exportaciones (N0): sin confirmación ni aviso (R8).
    for (const name of ['get_payroll_settings', 'export_payroll_report', 'export_paystub_pdf']) {
      const read = registry.get(name);
      expect(read?.readOnly).toBe(true);
      expect(read?.requiresConfirmation).toBeUndefined();
      expect(read?.fiscalResponsibility).toBeUndefined();
    }
    // Escrituras (N1): confirmación y aviso; fuera de un lote de varios por
    // no tener `compensate` (WriteBatchService.prepareStep).
    const expected: Record<string, 'standard' | 'strict'> = {
      create_employee: 'standard',
      create_payroll_run: 'standard',
      update_employee_fiscal_profile: 'strict',
      update_payroll_settings: 'strict',
    };
    for (const [name, responsibility] of Object.entries(expected)) {
      const tool = registry.get(name);
      expect(tool?.requiresConfirmation).toBe(true);
      expect(tool?.fiscalResponsibility).toBe(responsibility);
      expect(tool?.compensate).toBeUndefined();
      expect(tool?.domain).toBe('payroll');
    }
  });
});

describe('fiscal-responsibility-coverage · FV5 (TV5) en el catálogo real', () => {
  const registry = buildRegistry();

  it('configuraciones, preparación, vista previa y exportación de la exógena son consultas: sin tarjeta ni aviso (R8)', () => {
    for (const name of [
      'list_exogenous_configs',
      'validate_exogenous_readiness',
      'preview_exogenous_format',
      'export_exogenous_report',
    ]) {
      const tool = registry.get(name);
      expect(tool?.readOnly).toBe(true);
      expect(tool?.requiresConfirmation).toBeUndefined();
      expect(tool?.fiscalResponsibility).toBeUndefined();
    }
  });

  it('cambiar la asignación de la exógena: fiscal (strict), con confirmación y reversible', () => {
    const tool = registry.get('configure_exogenous_mapping');
    expect(tool?.requiresConfirmation).toBe(true);
    expect(tool?.fiscalResponsibility).toBe('strict');
    expect(tool?.irreversible).toBeUndefined();
    expect(tool?.requiredPermissions).toEqual(['store:exogenous:config:write']);
  })
});

describe('fiscal-responsibility-coverage · FV4 (TV4) en el catálogo real', () => {
  const registry = buildRegistry();

  it('las seis herramientas de cartera están en el catálogo con su contrato, sin cupo de crédito', () => {
    // Consultas y exportación (N0): sin confirmación ni aviso (R8).
    for (const name of [
      'get_receivables_aging',
      'get_customer_statement',
      'export_receivables_report',
    ]) {
      const read = registry.get(name);
      expect(read?.readOnly).toBe(true);
      expect(read?.requiresConfirmation).toBeUndefined();
      expect(read?.fiscalResponsibility).toBeUndefined();
    }
    // Perfil de cobro (N1): contable y reversible.
    const profile = registry.get('update_customer_collection_profile');
    expect(profile?.requiresConfirmation).toBe(true);
    expect(profile?.fiscalResponsibility).toBe('standard');
    expect(profile?.irreversible).toBeUndefined();
    // Acuerdo de pago y castigo: de a uno, nunca en un lote.
    for (const name of ['create_payment_agreement', 'write_off_receivable']) {
      const write = registry.get(name);
      expect(write?.requiresConfirmation).toBe(true);
      expect(write?.fiscalResponsibility).toBe('standard');
      expect(write?.irreversible).toBe(true);
    }
    // R14: ninguna herramienta de cupo de crédito en el catálogo.
    expect(
      registry.getAll().map((tool) => tool.name).filter((name) => /credit_limit|cupo/.test(name)),
    ).toEqual([]);
  });
});

describe('fiscal-responsibility-coverage · FV8 (TV8) en el catálogo real', () => {
  const registry = buildRegistry();

  it('la plantilla y la revisión del archivo son consultas: sin tarjeta ni aviso (R8)', () => {
    for (const name of ['download_fiscal_import_template', 'prepare_fiscal_import']) {
      const tool = registry.get(name);
      expect(tool?.readOnly).toBe(true);
      expect(tool?.requiresConfirmation).toBeUndefined();
      expect(tool?.fiscalResponsibility).toBeUndefined();
      expect(tool?.requiredPermissions).toEqual(['store:accounting:journal_entries:create']);
    }
  });

  it('aplicar la importación: contable (standard), con vista previa y confirmación, sin deshacer desde un lote', () => {
    const tool = registry.get('apply_fiscal_import');
    expect(tool?.requiresConfirmation).toBe(true);
    expect(tool?.fiscalResponsibility).toBe('standard');
    expect(typeof tool?.preview).toBe('function');
    expect(tool?.compensate).toBeUndefined();
    expect(tool?.requiredPermissions).toEqual(['store:accounting:journal_entries:create']);
  });
});

describe('fiscal-responsibility-coverage · FV7 (TV7) en el catálogo real', () => {
  const registry = buildRegistry();

  it('simular el cierre de año es una consulta: sin tarjeta ni aviso (R8)', () => {
    const tool = registry.get('simulate_year_end_close');
    expect(tool?.readOnly).toBe(true);
    expect(tool?.requiresConfirmation).toBeUndefined();
    expect(tool?.fiscalResponsibility).toBeUndefined();
  });

  it('cerrar y reabrir: fiscales, irreversibles (nunca en lote) y con aviso reforzado', () => {
    for (const name of ['execute_year_end_close', 'reopen_fiscal_period']) {
      const tool = registry.get(name);
      expect(tool?.requiresConfirmation).toBe(true);
      expect(tool?.fiscalResponsibility).toBe('strict');
      expect(tool?.irreversible).toBe(true);
      expect(tool?.compensate).toBeUndefined();
      expect(tool?.domain).toBe('fiscal');
    }
    expect(registry.get('reopen_fiscal_period')?.parameters.required).toContain('reason');
  });
});

describe('fiscal-responsibility-coverage · FV6 (TV6) en el catálogo real', () => {
  const registry = buildRegistry();

  it('centro de costo: consulta, reporte y exportación sin tarjeta; crear y editar con aviso standard, de a una', () => {
    // Consultas y exportación (N0): sin confirmación ni aviso (R8).
    for (const name of ['list_cost_centers', 'get_cost_center_report', 'export_cost_center_report']) {
      const tool = registry.get(name);
      expect(tool?.readOnly).toBe(true);
      expect(tool?.requiresConfirmation).toBeUndefined();
      expect(tool?.fiscalResponsibility).toBeUndefined();
      expect(tool?.domain).toBe('payroll');
    }
    // FV6 fix1 (P-FV6.1 = A): la tabla `cost_centers` por tienda. Escrituras
    // N1 con aviso standard, fuera de un lote (sin `compensate`) y editables.
    for (const name of ['create_cost_center', 'update_cost_center']) {
      const tool = registry.get(name);
      expect(tool?.requiresConfirmation).toBe(true);
      expect(tool?.fiscalResponsibility).toBe('standard');
      expect(tool?.compensate).toBeUndefined();
      expect(tool?.irreversible).toBeFalsy();
      expect(tool?.domain).toBe('payroll');
    }
  });
});
