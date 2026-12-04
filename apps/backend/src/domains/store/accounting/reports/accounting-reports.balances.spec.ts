import { AccountingReportsService } from './accounting-reports.service';

/**
 * FQ6 · RQ6.1-RQ6.4, RQ6.6, RQ6.9 (LC11): the reports with a fixed ledger and
 * an in-memory Prisma that really applies the filters the service sends, so
 * the squares are asserted on numbers, not on call shapes.
 *
 * Ledger of entity 1 (amounts in COP):
 *   Dic 2026  E1 Caja 1000 / Capital 1000 · E2 Caja 500 / Ventas 500
 *   Ene 2027  E3 Inventario 300 / Proveedores 300 · E4 Caja 200 / Ventas 200
 *             E5 Costo de ventas 120 / Inventario 120
 *   Feb 2027  E6 Servicios 50 / Caja 50 · E7 Devoluciones 20 / Caja 20
 *             E8 Cuenta de orden 900 / Contra 900 · E12 Materia prima 30 / Caja 30
 *             E9 Inventario 100 / Proveedores 100 (anulado) and E10 its reversal
 *             E11 Caja 999 / Ventas 999 (borrador: never read)
 */
type Line = {
  id: number;
  entry_id: number;
  account_id: number;
  debit_amount: number;
  credit_amount: number;
  description: string | null;
  third_party_name: string | null;
};

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

const PERIODS = [
  { id: 12, name: 'Diciembre 2026', accounting_entity_id: 1, start_date: d('2026-12-01'), end_date: d('2026-12-31'), status: 'closed' },
  { id: 1, name: 'Enero 2027', accounting_entity_id: 1, start_date: d('2027-01-01'), end_date: d('2027-01-31'), status: 'closed' },
  { id: 2, name: 'Febrero 2027', accounting_entity_id: 1, start_date: d('2027-02-01'), end_date: d('2027-02-28'), status: 'open' },
];

const ACCOUNTS = [
  { id: 1, code: '110505', name: 'Caja general', account_type: 'asset', nature: 'debit' },
  { id: 2, code: '143505', name: 'Mercancías', account_type: 'asset', nature: 'debit' },
  { id: 3, code: '220505', name: 'Proveedores nacionales', account_type: 'liability', nature: 'credit' },
  { id: 4, code: '310505', name: 'Capital autorizado', account_type: 'equity', nature: 'credit' },
  { id: 5, code: '413595', name: 'Venta de otros productos', account_type: 'revenue', nature: 'credit' },
  { id: 6, code: '417505', name: 'Devoluciones en ventas', account_type: 'revenue', nature: 'debit' },
  { id: 7, code: '513595', name: 'Otros servicios', account_type: 'expense', nature: 'debit' },
  { id: 8, code: '613595', name: 'Costo de otros productos', account_type: 'expense', nature: 'debit' },
  { id: 9, code: '710505', name: 'Materia prima', account_type: 'expense', nature: 'debit' },
  { id: 10, code: '810505', name: 'Bienes recibidos en custodia', account_type: 'asset', nature: 'debit' },
  { id: 11, code: '830505', name: 'Deudoras por contra', account_type: 'asset', nature: 'credit' },
];

let next_line = 1;
const ENTRIES: any[] = [];
const LINES: Line[] = [];
function entry(
  id: number,
  period_id: number,
  date: string,
  status: string,
  lines: Array<[number, number, number]>,
) {
  ENTRIES.push({
    id,
    fiscal_period_id: period_id,
    accounting_entity_id: 1,
    entry_number: `AE-${id}`,
    entry_date: d(date),
    description: `Asiento ${id}`,
    entry_type: 'manual',
    status,
    store: { id: 1, name: 'Tienda' },
  });
  for (const [account_id, debit_amount, credit_amount] of lines) {
    LINES.push({
      id: next_line++,
      entry_id: id,
      account_id,
      debit_amount,
      credit_amount,
      description: null,
      third_party_name: null,
    });
  }
}

entry(1, 12, '2026-12-01', 'posted', [[1, 1000, 0], [4, 0, 1000]]);
entry(2, 12, '2026-12-15', 'posted', [[1, 500, 0], [5, 0, 500]]);
entry(3, 1, '2027-01-05', 'posted', [[2, 300, 0], [3, 0, 300]]);
entry(4, 1, '2027-01-10', 'posted', [[1, 200, 0], [5, 0, 200]]);
entry(5, 1, '2027-01-10', 'posted', [[8, 120, 0], [2, 0, 120]]);
entry(6, 2, '2027-02-03', 'posted', [[7, 50, 0], [1, 0, 50]]);
entry(7, 2, '2027-02-04', 'posted', [[6, 20, 0], [1, 0, 20]]);
entry(8, 2, '2027-02-05', 'posted', [[10, 900, 0], [11, 0, 900]]);
entry(9, 2, '2027-02-06', 'voided', [[2, 100, 0], [3, 0, 100]]);
entry(10, 2, '2027-02-07', 'posted', [[3, 100, 0], [2, 0, 100]]);
entry(11, 2, '2027-02-08', 'draft', [[1, 999, 0], [5, 0, 999]]);
entry(12, 2, '2027-02-09', 'posted', [[9, 30, 0], [1, 0, 30]]);

function dateOk(value: Date, f: any): boolean {
  if (!f) return true;
  const t = value.getTime();
  if (f.gte && t < new Date(f.gte).getTime()) return false;
  if (f.gt && t <= new Date(f.gt).getTime()) return false;
  if (f.lte && t > new Date(f.lte).getTime()) return false;
  if (f.lt && t >= new Date(f.lt).getTime()) return false;
  return true;
}

function entryMatches(e: any, where: any): boolean {
  if (!where) return true;
  if (where.fiscal_period_id != null && e.fiscal_period_id !== where.fiscal_period_id) return false;
  if (where.accounting_entity_id != null && e.accounting_entity_id !== where.accounting_entity_id) return false;
  if (where.status) {
    const allowed = typeof where.status === 'string' ? [where.status] : where.status.in;
    if (!allowed.includes(e.status)) return false;
  }
  if (where.entry_date && !dateOk(e.entry_date, where.entry_date)) return false;
  if (where.fiscal_period) {
    const p = PERIODS.find((x) => x.id === e.fiscal_period_id)!;
    if (!dateOk(p.start_date, where.fiscal_period.start_date)) return false;
    if (!dateOk(p.end_date, where.fiscal_period.end_date)) return false;
  }
  if (where.OR && !where.OR.some((w: any) => entryMatches(e, w))) return false;
  return true;
}

function buildPrisma() {
  const lineIn = (where: any) =>
    LINES.filter(
      (l) =>
        (!where.entry_id?.in || where.entry_id.in.includes(l.entry_id)) &&
        (where.account_id == null || l.account_id === where.account_id),
    );
  return {
    fiscal_periods: {
      findFirst: jest.fn(async ({ where }: any) => PERIODS.find((p) => p.id === where.id) ?? null),
      findMany: jest.fn(async () => []),
    },
    chart_of_accounts: {
      findFirst: jest.fn(async ({ where }: any) => ACCOUNTS.find((a) => a.id === where.id) ?? null),
      findMany: jest.fn(async ({ where }: any) => ACCOUNTS.filter((a) => where.id.in.includes(a.id))),
    },
    accounting_entries: {
      findMany: jest.fn(async ({ where }: any) =>
        ENTRIES.filter((e) => entryMatches(e, where)).map((e) => ({ id: e.id })),
      ),
    },
    accounting_entry_lines: {
      groupBy: jest.fn(async ({ where }: any) => {
        const by = new Map<number, { debit: number; credit: number }>();
        for (const l of lineIn(where)) {
          const acc = by.get(l.account_id) ?? { debit: 0, credit: 0 };
          acc.debit += l.debit_amount;
          acc.credit += l.credit_amount;
          by.set(l.account_id, acc);
        }
        return [...by.entries()].map(([account_id, s]) => ({
          account_id,
          _sum: { debit_amount: s.debit, credit_amount: s.credit },
        }));
      }),
      aggregate: jest.fn(async ({ where }: any) => {
        const lines = lineIn(where);
        return {
          _sum: {
            debit_amount: lines.reduce((s, l) => s + l.debit_amount, 0),
            credit_amount: lines.reduce((s, l) => s + l.credit_amount, 0),
          },
        };
      }),
      findMany: jest.fn(async ({ where }: any) =>
        lineIn(where)
          .map((l) => ({ ...l, entry: ENTRIES.find((e) => e.id === l.entry_id) }))
          .sort(
            (a, b) =>
              a.entry.entry_date.getTime() - b.entry.entry_date.getTime() || a.id - b.id,
          ),
      ),
    },
  };
}

// No request context: the store filter resolves to the organization view.
const fiscalScope = { getFiscalScope: jest.fn().mockResolvedValue('STORE') };
const service = () =>
  new AccountingReportsService(buildPrisma() as any, fiscalScope as never);
const byCode = (rows: any[], code: string) => rows.find((r) => r.account_code === code);

describe('AccountingReportsService · FQ6 balances with a fixed ledger', () => {
  describe('trial balance (RQ6.1, RQ6.2, RQ6.4, RQ6.9)', () => {
    it('returns the shape the screen reads and Σ debits = Σ credits', async () => {
      const report: any = await service().getTrialBalance({ fiscal_period_id: 2 } as any);

      expect(Array.isArray(report.accounts)).toBe(true);
      expect(report.totals).toEqual({
        total_debit: 1200,
        total_credit: 1200,
        difference: 0,
        is_balanced: true,
      });
      expect(report.basis).toEqual(
        expect.objectContaining({
          accounting_entity_id: 1,
          fiscal_period_id: 2,
          mode: 'period',
          included_statuses: ['posted', 'voided'],
        }),
      );
    });

    it('a voided entry and its reversal net to $0 and drafts are never read', async () => {
      const report: any = await service().getTrialBalance({ fiscal_period_id: 2 } as any);

      const inventory = byCode(report.accounts, '143505');
      expect(inventory.total_debit).toBe(100);
      expect(inventory.total_credit).toBe(100);
      expect(inventory.balance).toBe(0);
      const suppliers = byCode(report.accounts, '220505');
      expect(suppliers.balance).toBe(0);
      // E11 (draft, $999) is absent: Caja only moves by the Feb credits.
      expect(byCode(report.accounts, '110505')).toEqual(
        expect.objectContaining({ total_debit: 0, total_credit: 100 }),
      );
    });

    it('lists memorandum accounts (classes 8 and 9) completely', async () => {
      const report: any = await service().getTrialBalance({ fiscal_period_id: 2 } as any);

      expect(byCode(report.accounts, '810505')).toEqual(
        expect.objectContaining({ section: 'memorandum', total_debit: 900, signed_balance: 900 }),
      );
      expect(byCode(report.accounts, '830505')).toEqual(
        expect.objectContaining({ section: 'memorandum', total_credit: 900, signed_balance: 900 }),
      );
    });
  });

  describe('balance sheet (RQ6.3, RQ6.4, RQ6.9)', () => {
    it('February carries January and December balances (cumulative to the cut-off)', async () => {
      const report: any = await service().getBalanceSheet({ fiscal_period_id: 2 } as any);

      expect(byCode(report.assets.accounts, '110505').signed_balance).toBe(1600);
      expect(byCode(report.assets.accounts, '143505').signed_balance).toBe(180);
      expect(byCode(report.liabilities.accounts, '220505').signed_balance).toBe(300);
      expect(byCode(report.equity.accounts, '310505').signed_balance).toBe(1000);
      expect(report.basis).toEqual(
        expect.objectContaining({ mode: 'cumulative', cut_off_date: d('2027-02-28') }),
      );
    });

    it('adds the result of the year and the prior unclosed result: assets = liabilities + equity + result', async () => {
      const report: any = await service().getBalanceSheet({ fiscal_period_id: 2 } as any);

      // 2027: ventas 200 − devoluciones 20 − costo 120 − servicios 50 − materia prima 30
      expect(report.result_of_the_year).toEqual({ year: 2027, current: -20, prior_unclosed: 500 });
      const names = report.equity.accounts.map((a: any) => a.account_name);
      expect(names).toEqual(
        expect.arrayContaining([
          'Resultado del ejercicio 2027',
          'Resultados de ejercicios anteriores sin trasladar',
        ]),
      );
      expect(report.assets.total).toBe(1780);
      expect(report.liabilities.total).toBe(300);
      expect(report.equity.total).toBe(1480);
      expect(report.balance_check).toEqual({
        total_assets: 1780,
        total_liabilities_and_equity: 1780,
        difference: 0,
        is_balanced: true,
      });
    });

    it('keeps memorandum accounts in their informative section, outside the totals', async () => {
      const report: any = await service().getBalanceSheet({ fiscal_period_id: 2 } as any);

      expect(report.memorandum_accounts.accounts.map((a: any) => a.account_code)).toEqual([
        '810505',
        '830505',
      ]);
      expect(report.memorandum_accounts.total_debit).toBe(900);
      const all_codes = [
        ...report.assets.accounts,
        ...report.liabilities.accounts,
        ...report.equity.accounts,
      ].map((a: any) => a.account_code);
      expect(all_codes).not.toContain('810505');
      expect(all_codes).not.toContain('830505');
    });

    it('January balances too, with only December as prior unclosed result', async () => {
      const report: any = await service().getBalanceSheet({ fiscal_period_id: 1 } as any);

      expect(report.result_of_the_year).toEqual({ year: 2027, current: 80, prior_unclosed: 500 });
      expect(report.balance_check.is_balanced).toBe(true);
      expect(report.balance_check.total_assets).toBe(1880);
    });
  });

  describe('income statement (RQ6.6)', () => {
    it('separates classes 4, 6, 7 and 5 with gross profit and section signs', async () => {
      const january: any = await service().getIncomeStatement({ fiscal_period_id: 1 } as any);
      expect(january.revenue.total).toBe(200);
      expect(january.cost_of_sales.total).toBe(120);
      expect(january.gross_profit).toBe(80);
      expect(january.operating_expenses.total).toBe(0);
      expect(january.net_income).toBe(80);

      const february: any = await service().getIncomeStatement({ fiscal_period_id: 2 } as any);
      // Returns (debit on revenue) reduce revenue instead of adding to it.
      expect(byCode(february.revenue.accounts, '417505').signed_balance).toBe(-20);
      expect(february.revenue.total).toBe(-20);
      expect(february.production_costs.total).toBe(30);
      expect(february.gross_profit).toBe(-50);
      expect(february.operating_expenses.total).toBe(50);
      expect(february.net_income).toBe(-100);
      expect(february.expenses.total).toBe(80);
    });
  });

  describe('general ledger (RQ6.2, RQ6.6)', () => {
    it('opens with the balance of earlier periods and runs by nature', async () => {
      const report: any = await service().getGeneralLedger({ fiscal_period_id: 2, account_id: 1 } as any);

      expect(report.opening_balance).toBe(1700);
      expect(report.lines.map((l: any) => l.running_balance)).toEqual([1650, 1630, 1600]);
      expect(report.closing_balance).toBe(1600);
      expect(report.totals).toEqual({ total_debit: 0, total_credit: 100, final_balance: 1600 });
    });

    it('a credit-nature account runs positive and the void pair nets to zero', async () => {
      const report: any = await service().getGeneralLedger({ fiscal_period_id: 2, account_id: 3 } as any);

      expect(report.opening_balance).toBe(300);
      expect(report.lines.map((l: any) => [l.entry_status, l.running_balance])).toEqual([
        ['voided', 400],
        ['posted', 300],
      ]);
      expect(report.closing_balance).toBe(300);
    });
  });
});
