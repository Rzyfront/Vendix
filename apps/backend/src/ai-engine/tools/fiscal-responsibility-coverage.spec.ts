import {
  AIToolRegistry,
  fiscalResponsibilityProblem,
  stampFiscalResponsibility,
} from './ai-tool-registry';
import type { RegisteredTool } from './interfaces/tool.interface';
import { createAccountingTools } from './domains/accounting.tools';
import { createCashRegisterTools } from './domains/cash-register.tools';
import { createExpenseTools } from './domains/expenses.tools';
import { createFinanceOpsTools } from './domains/finance-ops.tools';
import { createFiscalTools } from './domains/fiscal.tools';
import { createInventoryTools } from './domains/inventory.tools';
import { createInvoicingTools } from './domains/invoicing.tools';
import { createOrdersTools } from './domains/orders.tools';
import { createPaymentTools } from './domains/payments.tools';
import { createPayrollTools } from './domains/payroll.tools';
import { createProductTools } from './domains/products.tools';
import { createPurchasingTools } from './domains/purchasing.tools';
import { createReceivablesPayablesTools } from './domains/receivables-payables.tools';
import { createReturnTools } from './domains/returns.tools';
import { createSettingsAdminTools } from './domains/settings-admin.tools';
import { createSubscriptionTools } from './domains/subscriptions.tools';
import { createWithholdingTools } from './domains/withholding.tools';

/**
 * FV0 · TV0.1 (R1, R3, A5 · RV0.1, RV0.4) — red de cobertura de
 * `fiscalResponsibility`.
 *
 * Toda escritura fiscal o contable declara quién responde por ella, para que
 * la tarjeta de confirmación muestre el aviso (reforzado en `strict`). Una
 * herramienta nueva en estos dominios, o con nombre fiscal en cualquier otro,
 * que llegue sin la marca rompe este spec antes de llegar a producción.
 *
 * Fuera de la red (operación, no módulo fiscal ni contable; su contabilidad es
 * automática): gastos, pagos POS, caja, órdenes, compras, inventario.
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
const FISCAL_TOOLS_ELSEWHERE = [
  'update_fiscal_data',
  'start_fiscal_wizard',
  'migrate_fiscal_scope',
];

/** Nombre fiscal o contable en cualquier dominio (red por nombre). */
const FISCAL_NAME_PATTERN =
  /dian|fiscal|declaration|exogenous|journal|puc_|account_mapping|tax_category|payroll|withholding|invoice|settlement|depreciation/;

/** Emisión o envío ante la DIAN (N3): siempre `strict` e irreversible. */
const DIAN_EMISSION_PATTERN = /dian|send_invoice|accept_invoice|submit_|declaration_submitted/;

/**
 * Inventario fijado (entregable FV0): herramienta → responsabilidad. Quitar o
 * cambiar una marca, o añadir una escritura fiscal sin sumarla aquí, rompe el
 * spec y obliga a revisar el aviso.
 */
const INVENTORY: Record<string, 'standard' | 'strict'> = {
  // Contabilidad
  create_journal_entry: 'standard',
  post_journal_entry: 'standard',
  void_journal_entry: 'standard',
  create_fiscal_period: 'standard',
  close_fiscal_period: 'standard',
  create_puc_account: 'standard',
  update_puc_account: 'standard',
  update_account_mapping: 'standard',
  reset_account_mappings: 'standard',
  retry_entry_failure: 'standard',
  // Operaciones financieras
  run_depreciation: 'standard',
  auto_match_bank: 'standard',
  // Cartera y cuentas por pagar
  collect_receivable: 'standard',
  pay_payable: 'standard',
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
  // Obligaciones y declaraciones
  generate_fiscal_obligations: 'strict',
  create_declaration_draft: 'strict',
  recalculate_declaration: 'strict',
  approve_declaration: 'strict',
  mark_declaration_submitted: 'strict',
  run_close_checks: 'strict',
  close_fiscal_session: 'strict',
  // Facturación electrónica
  validate_invoice: 'strict',
  send_invoice_dian: 'strict',
  accept_invoice: 'strict',
  create_invoice_from_order: 'strict',
  promote_dian_to_production: 'strict',
  upload_dian_certificate: 'strict',
  // Retenciones y exógena
  generate_exogenous_report: 'strict',
  submit_exogenous_report: 'strict',
  create_tax_category: 'strict',
  update_tax_category: 'strict',
  // Datos fiscales de la tienda
  update_fiscal_data: 'strict',
  start_fiscal_wizard: 'strict',
  migrate_fiscal_scope: 'strict',
};

function buildRegistry(): AIToolRegistry {
  // Las fábricas solo tocan `deps` dentro de handlers/previews.
  const deps = {} as any;
  const registry = new AIToolRegistry(deps);
  for (const factory of [
    createAccountingTools,
    createCashRegisterTools,
    createExpenseTools,
    createFinanceOpsTools,
    createFiscalTools,
    createInventoryTools,
    createInvoicingTools,
    createOrdersTools,
    createPaymentTools,
    createPayrollTools,
    createProductTools,
    createPurchasingTools,
    createReceivablesPayablesTools,
    createReturnTools,
    createSettingsAdminTools,
    createSubscriptionTools,
    createWithholdingTools,
  ]) {
    registry.registerMany(factory(deps));
  }
  return registry;
}

const isWrite = (t: RegisteredTool) =>
  t.requiresConfirmation === true && t.readOnly !== true && t.clientSide !== true;

describe('fiscal-responsibility-coverage · TV0.1', () => {
  const registry = buildRegistry();
  const writes = registry.getAll().filter(isWrite);

  it('toda escritura de un dominio contable declara standard', () => {
    const violators = writes
      .filter((t) => ACCOUNTING_DOMAINS.includes(t.domain))
      .filter((t) => !t.fiscalResponsibility)
      .map((t) => `${t.domain}/${t.name}`);
    expect(violators).toEqual([]);
  });

  it('toda escritura de un dominio fiscal declara strict', () => {
    const violators = writes
      .filter((t) => FISCAL_DOMAINS.includes(t.domain))
      .filter((t) => t.fiscalResponsibility !== 'strict')
      .map((t) => `${t.domain}/${t.name}`);
    expect(violators).toEqual([]);
  });

  it('ninguna escritura con nombre fiscal o contable queda sin declarar, en ningún dominio', () => {
    const violators = writes
      .filter((t) => FISCAL_NAME_PATTERN.test(t.name))
      .filter((t) => !t.fiscalResponsibility)
      .map((t) => `${t.domain}/${t.name}`);
    expect(violators).toEqual([]);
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

  describe('las cinco contradicciones del inventario, corregidas', () => {
    it('export_payroll_ach es lectura y ya no se marca irreversible', () => {
      const tool = registry.get('export_payroll_ach');
      expect(tool?.readOnly).toBe(true);
      expect(tool?.irreversible).not.toBe(true);
    });

    it.each([
      'update_fiscal_data',
      'start_fiscal_wizard',
      'migrate_fiscal_scope',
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
