import * as fs from 'fs';
import * as path from 'path';

/**
 * F1 · T1.3 (F1-R7 · DT-32 / R32) — red de cobertura de `storeVisibilityWhere`.
 *
 * Falla si un archivo de `domains/store`, `domains/fiscal-operations`,
 * `domains/received-documents` o `ai-engine/tools` lee un modelo de la tabla A
 * (o `employee_advances`, que no pasa por el hook de `StorePrismaService`) sin
 * pasar por el helper ni estar en la lista de exclusión de abajo. La tabla B
 * restante la filtra `StorePrismaService` con el mismo helper (se comprueba al
 * final).
 *
 * Agregar un archivo a la exclusión exige una razón de las categorías firmadas
 * por el ODD de F1: asientos automáticos, numeración/emisión, jobs, cierre
 * fiscal y declaraciones/documentos del NIT, configuración del NIT completa en
 * lectura, o lectura por un registro de la tienda ya aislado.
 */
const SRC = path.resolve(__dirname, '../..');
const DIRS = [
  'domains/store',
  'domains/fiscal-operations',
  'domains/received-documents',
  'ai-engine/tools',
];
const MODELS = [
  'accounting_entries',
  'payroll_runs',
  'payroll_settlements',
  'withholding_calculations',
  'fiscal_transmissions',
  'fiscal_evidences',
  'fiscal_operation_events',
  'fiscal_close_sessions',
  'fiscal_obligations',
  'tax_declaration_drafts',
  'invoice_resolutions',
  'accounting_account_mappings',
  'employee_advances',
];
const READ = new RegExp(
  `\\.(${MODELS.join('|')})\\s*\\.\\s*(findMany|findFirst|findUnique|findFirstOrThrow|findUniqueOrThrow|count|aggregate|groupBy)\\(`,
);
const USES_HELPER =
  /storeVisibilityWhere|withStoreVisibility|visibilityFragment|mergeVisibility/;

type Reason =
  | 'asientos automáticos'
  | 'numeración y emisión (F2)'
  | 'jobs y recordatorios'
  | 'cierre fiscal y declaraciones/documentos del NIT'
  | 'configuración del NIT completa en lectura'
  | 'lectura por un registro de la tienda ya aislado';

/** Lista de exclusión firmada (F1-R7). Ruta relativa a `src/`. */
export const STORE_VISIBILITY_EXCLUSIONS: Record<string, Reason> = {
  // Asientos automáticos y su contabilidad (leen la entidad entera, DT-32).
  'domains/store/accounting/auto-entries/auto-entry.service.ts':
    'asientos automáticos',
  'domains/store/accounting/auto-entries/payment-invoice-branch.util.ts':
    'asientos automáticos',
  'domains/store/accounting/auto-entries/manual-refund-delivery.service.ts':
    'asientos automáticos',
  'domains/store/accounting/account-mappings/account-mapping.service.ts':
    'configuración del NIT completa en lectura',
  // Numeración, resoluciones y emisión DIAN (F2).
  'domains/store/invoicing/invoicing.service.ts': 'numeración y emisión (F2)',
  'domains/store/invoicing/invoice-flow/invoice-flow.service.ts':
    'numeración y emisión (F2)',
  'domains/store/invoicing/pos/pos-fiscal-emission.service.ts':
    'numeración y emisión (F2)',
  'domains/store/invoicing/credit-notes/credit-notes.service.ts':
    'numeración y emisión (F2)',
  'domains/store/invoicing/credit-notes/credit-note-balance.service.ts':
    'numeración y emisión (F2)',
  'domains/store/invoicing/services/fiscal-transmission-ledger.service.ts':
    'numeración y emisión (F2)',
  'domains/store/invoicing/utils/cross-tenant-numbering-guard.util.ts':
    'numeración y emisión (F2)',
  'domains/store/invoicing/utils/invoice-number-generator.ts':
    'numeración y emisión (F2)',
  'domains/store/invoicing/utils/resolution-selection.util.ts':
    'numeración y emisión (F2)',
  'domains/store/invoicing/utils/resolutions-in-use.util.ts':
    'numeración y emisión (F2)',
  'domains/store/invoicing/utils/resolution-archive.util.ts':
    'numeración y emisión (F2)',
  'domains/store/invoicing/providers/fiscal-production-readiness.service.ts':
    'configuración del NIT completa en lectura',
  'domains/store/invoicing/resolutions/resolutions.service.ts':
    'configuración del NIT completa en lectura',
  'domains/store/invoicing/dian-config/dian-test.service.ts':
    'configuración del NIT completa en lectura',
  'domains/store/invoicing/dian-config/dian-numbering-range.service.ts':
    'configuración del NIT completa en lectura',
  'domains/store/invoicing/dian-config/dian-config.service.ts':
    'configuración del NIT completa en lectura',
  'domains/store/workflows/connectors/connectors.service.ts':
    'configuración del NIT completa en lectura',
  'domains/fiscal-operations/services/fiscal-config-checklist.service.ts':
    'configuración del NIT completa en lectura',
  // Jobs y recordatorios.
  'domains/fiscal-operations/services/fiscal-calendar-reminders.service.ts':
    'jobs y recordatorios',
  'domains/store/reminders/reminder-links.ts': 'jobs y recordatorios',
  // Cierre, consolidación y documentos legales del NIT (certificados, exógena).
  'domains/store/accounting/fiscal-periods/fiscal-periods.service.ts':
    'cierre fiscal y declaraciones/documentos del NIT',
  'domains/store/accounting/consolidation/intercompany-detection.service.ts':
    'cierre fiscal y declaraciones/documentos del NIT',
  'domains/store/exogenous/exogenous-generator.service.ts':
    'cierre fiscal y declaraciones/documentos del NIT',
  'domains/store/withholding-tax/withholding-received-certificates.service.ts':
    'cierre fiscal y declaraciones/documentos del NIT',
  'domains/store/print-formats/providers/withholding-suffered.provider.ts':
    'cierre fiscal y declaraciones/documentos del NIT',
  'domains/store/print-formats/providers/withholding-practiced.provider.ts':
    'cierre fiscal y declaraciones/documentos del NIT',
  'domains/store/print-formats/providers/withholding-employee.provider.ts':
    'cierre fiscal y declaraciones/documentos del NIT',
  'domains/received-documents/services/received-document-accounting-evidence.service.ts':
    'cierre fiscal y declaraciones/documentos del NIT',
  'domains/received-documents/services/received-buyer-event-enablement.service.ts':
    'configuración del NIT completa en lectura',
  // Lecturas por un registro de la tienda ya aislado (orden, pago, compra,
  // corrida ya validada con el helper). La conciliación bancaria ya no está
  // aquí: filtra sus asientos con el helper (P1-2 de la revisión r1).
  'domains/store/payments/payments.service.ts':
    'lectura por un registro de la tienda ya aislado',
  'domains/store/orders/purchase-orders/purchase-orders.service.ts':
    'lectura por un registro de la tienda ya aislado',
  'domains/store/orders/order-flow/services/refund-calculation.service.ts':
    'lectura por un registro de la tienda ya aislado',
  'domains/store/orders/services/order-shipping-tax-repair.service.ts':
    'lectura por un registro de la tienda ya aislado',
  'domains/store/payroll/calculation/payroll-calculation.service.ts':
    'lectura por un registro de la tienda ya aislado',
  'domains/store/analytics/services/financial-analytics.service.ts':
    'lectura por un registro de la tienda ya aislado',
  // Busca asientos por `source_id` de órdenes, compras y pagos que ya leyó
  // con el scope de tienda (`postedSources`).
  'domains/store/accounting/reports/unposted-documents.service.ts':
    'lectura por un registro de la tienda ya aislado',
};

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')
      ? [full]
      : [];
  });
}

describe('storeVisibilityWhere: cobertura de lecturas (F1-R7)', () => {
  const files = DIRS.flatMap((d) => walk(path.join(SRC, d)));
  const readers = files
    .filter((f) => READ.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(SRC, f).split(path.sep).join('/'));

  it('encuentra lecturas que revisar (el escáner funciona)', () => {
    expect(readers.length).toBeGreaterThan(10);
  });

  it('toda lectura pasa por el helper o está en la exclusión firmada', () => {
    const uncovered = readers.filter(
      (rel) =>
        !STORE_VISIBILITY_EXCLUSIONS[rel] &&
        !USES_HELPER.test(fs.readFileSync(path.join(SRC, rel), 'utf8')),
    );
    expect(uncovered).toEqual([]);
  });

  it('la exclusión no guarda archivos que ya no existen o ya no leen', () => {
    const stale = Object.keys(STORE_VISIBILITY_EXCLUSIONS).filter(
      (rel) => !readers.includes(rel),
    );
    expect(stale).toEqual([]);
  });

  it('las herramientas de Vex no leen estos modelos directo (pasan por los servicios)', () => {
    expect(readers.filter((rel) => rel.startsWith('ai-engine/tools'))).toEqual(
      [],
    );
  });

  it('la tabla B restante la filtra StorePrismaService con el mismo helper', () => {
    const prisma = fs.readFileSync(
      path.join(SRC, 'prisma/services/store-prisma.service.ts'),
      'utf8',
    );
    expect(prisma).toMatch(/storeVisibilityWhere\(model/);
    for (const model of [
      'accounts_payable',
      'payroll_novelties',
      'fixed_assets',
      'budgets',
      'late_withholdings',
    ]) {
      expect(prisma).toMatch(new RegExp(`\\n\\s+${model}: \\[\\]`));
    }
  });
});
