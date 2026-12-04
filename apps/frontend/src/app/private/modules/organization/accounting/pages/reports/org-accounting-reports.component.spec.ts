import {
  buildReportTable,
  reportFileName,
  reportToCsv,
} from './org-accounting-reports.component';
import { entryEstablishmentLabel } from '../journal-entries/journal-entries.component';
import {
  OrgBalanceSheetReport,
  OrgIncomeStatementReport,
  OrgReportMeta,
} from '../../services/org-accounting.service';

/**
 * F9 · T9.5: the organization's reports. The screen and the download are
 * built from the same rows (F9-R12), titles and establishments are names,
 * never ids (F9-R13), and memorandum accounts are a separate informative
 * section (F9-R9).
 */
const META: OrgReportMeta = {
  scope: 'establishment',
  establishment: 'store',
  store_name: 'Tienda Norte',
  entity_name: 'Comercial D SAS',
  entity_tax_id: '900123456-7',
  scope_label: 'Tienda Norte',
  title: 'Estado de resultados por establecimiento — Tienda Norte',
};

const account = (code: string, name: string, signed: number) => ({
  account_id: 7,
  account_code: code,
  account_name: name,
  total_debit: 0,
  total_credit: 0,
  balance: 0,
  signed_balance: signed,
});

const INCOME: OrgIncomeStatementReport = {
  revenue: { accounts: [account('413505', 'Ventas', 1500000)], total: 1500000 },
  cost_of_sales: { accounts: [], total: 0 },
  production_costs: { accounts: [], total: 0 },
  operating_expenses: { accounts: [account('510506', 'Sueldos', 400000)], total: 400000 },
  gross_profit: 1500000,
  net_income: 1100000,
  meta: META,
};

const BALANCE: OrgBalanceSheetReport = {
  assets: { accounts: [account('110505', 'Caja general', -30000)], total: -30000 },
  liabilities: { accounts: [], total: 0 },
  equity: { accounts: [account('', 'Resultado del ejercicio 2026', -30000)], total: -30000 },
  memorandum_accounts: {
    note: 'Cuentas de orden (informativas): no suman a los totales ni al cuadre.',
    accounts: [account('830505', 'Bienes recibidos en arriendo', 500000)],
    total_debit: 500000,
    total_credit: 0,
  },
  balance_check: {
    total_assets: -30000,
    total_liabilities_and_equity: -30000,
    difference: 0,
    is_balanced: true,
  },
  meta: { ...META, title: 'Estado de situación por establecimiento (de gestión) — Tienda Sur' },
};

describe('OrgAccountingReports · F9', () => {
  it('income statement: sections, totals and result, with the figures of the API', () => {
    const table = buildReportTable('income-statement', INCOME);
    const cells = table.rows.map((r) => r.cells);
    expect(cells).toContain(['413505', 'Ventas', 1500000]);
    expect(cells).toContain(['', 'Utilidad bruta', 1500000]);
    expect(cells).toContain(['', 'Resultado del periodo', 1100000]);
  });

  it('balance sheet: a credit balance on an asset stays negative; memorandum accounts after the totals (F9-R8, F9-R9)', () => {
    const table = buildReportTable('balance-sheet', BALANCE);
    const cells = table.rows.map((r) => r.cells);
    expect(cells).toContain(['110505', 'Caja general', -30000]);
    expect(cells).toContain(['', 'Total activos', -30000]);
    const totalIdx = cells.findIndex((c) => c[1] === 'Total pasivo y patrimonio');
    const memoIdx = cells.findIndex((c) => c[1] === 'Cuentas de orden (informativas)');
    expect(memoIdx).toBeGreaterThan(totalIdx);
    expect(cells[totalIdx][2]).toBe(-30000);
  });

  it('the download has the same figures as the screen, the title and the store name (F9-R12)', () => {
    const table = buildReportTable('income-statement', INCOME);
    const csv = reportToCsv(META, 'Noviembre 2026', table);
    expect(csv).toContain('Estado de resultados por establecimiento — Tienda Norte');
    expect(csv).toContain('Alcance: Tienda Norte');
    expect(csv).toContain('413505;Ventas;1500000.00');
    expect(csv).toContain(';Resultado del periodo;1100000.00');
    expect(reportFileName(META, 'Noviembre 2026')).toBe(
      'estado-de-resultados-por-establecimiento-tienda-norte-noviembre-2026.csv',
    );
  });

  it('libro diario: establishment by name, «Sin establecimiento» and «Traslados internos», never an id (F9-R13)', () => {
    expect(entryEstablishmentLabel({ id: 9, store: { id: 11, name: 'Tienda Norte' } })).toBe('Tienda Norte');
    expect(entryEstablishmentLabel({ id: 9, store: null })).toBe('Sin establecimiento (organización)');
    expect(entryEstablishmentLabel({ id: 9, store: null, source_type: 'stock_transfer' })).toBe(
      'Traslados internos',
    );
  });
});
