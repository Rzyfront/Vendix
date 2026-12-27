import { RequestContextService } from '../../../../common/context/request-context.service';
import { AccountingReportsService } from './accounting-reports.service';

/**
 * FQ6 + F1 · T1.3: one organization with a single NIT (fiscal_scope
 * ORGANIZATION, one accounting entity) and two stores. A store's reports add
 * only its own entries, including the cumulative balance sheet and the ledger
 * opening balance; the organization's consolidated view adds both and squares.
 *
 * Ledger of entity 1 (amounts in COP):
 *   Dic 2026  A: Caja 1000 / Capital 1000   B: Caja 5000 / Capital 5000
 *   Ene 2027  A: Caja 200 / Ventas 200      B: Caja 700 / Ventas 700
 *             B: Mercancías 400 / Proveedores 400
 *             Entity (no store): Caja 50 / Capital 50
 */
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const STORE_A = 10;
const STORE_B = 20;

const PERIODS = [
  { id: 12, name: 'Diciembre 2026', accounting_entity_id: 1, start_date: d('2026-12-01'), end_date: d('2026-12-31'), status: 'closed' },
  { id: 1, name: 'Enero 2027', accounting_entity_id: 1, start_date: d('2027-01-01'), end_date: d('2027-01-31'), status: 'open' },
];

const ACCOUNTS = [
  { id: 1, code: '110505', name: 'Caja general', account_type: 'asset', nature: 'debit' },
  { id: 2, code: '143505', name: 'Mercancías', account_type: 'asset', nature: 'debit' },
  { id: 3, code: '220505', name: 'Proveedores nacionales', account_type: 'liability', nature: 'credit' },
  { id: 4, code: '310505', name: 'Capital autorizado', account_type: 'equity', nature: 'credit' },
  { id: 5, code: '413595', name: 'Venta de otros productos', account_type: 'revenue', nature: 'credit' },
];

const ENTRIES: any[] = [];
const LINES: any[] = [];
function entry(
  id: number,
  store_id: number | null,
  period_id: number,
  date: string,
  lines: Array<[number, number, number]>,
) {
  ENTRIES.push({
    id,
    store_id,
    fiscal_period_id: period_id,
    accounting_entity_id: 1,
    entry_number: `AE-${id}`,
    entry_date: d(date),
    description: `Asiento ${id}`,
    entry_type: 'manual',
    status: 'posted',
    store: store_id ? { id: store_id, name: `Tienda ${store_id}` } : null,
  });
  for (const [account_id, debit_amount, credit_amount] of lines) {
    LINES.push({ id: LINES.length + 1, entry_id: id, account_id, debit_amount, credit_amount, description: null, third_party_name: null });
  }
}

entry(1, STORE_A, 12, '2026-12-01', [[1, 1000, 0], [4, 0, 1000]]);
entry(2, STORE_B, 12, '2026-12-02', [[1, 5000, 0], [4, 0, 5000]]);
entry(3, STORE_A, 1, '2027-01-10', [[1, 200, 0], [5, 0, 200]]);
entry(4, STORE_B, 1, '2027-01-11', [[1, 700, 0], [5, 0, 700]]);
entry(5, STORE_B, 1, '2027-01-12', [[2, 400, 0], [3, 0, 400]]);
entry(6, null, 1, '2027-01-13', [[1, 50, 0], [4, 0, 50]]);

function dateOk(value: Date, f: any): boolean {
  if (!f) return true;
  const t = value.getTime();
  if (f.gte && t < new Date(f.gte).getTime()) return false;
  if (f.lte && t > new Date(f.lte).getTime()) return false;
  if (f.lt && t >= new Date(f.lt).getTime()) return false;
  return true;
}

/** Applies the filters the service sends, `AND` and `store_id` included. */
function entryMatches(e: any, where: any): boolean {
  if (!where) return true;
  if (where.AND && !where.AND.every((w: any) => entryMatches(e, w))) return false;
  if (where.OR && !where.OR.some((w: any) => entryMatches(e, w))) return false;
  if ('store_id' in where && e.store_id !== where.store_id) return false;
  const some = where.accounting_entry_lines?.some;
  if (some && !LINES.some((l) => l.entry_id === e.id && (l.store_id ?? null) === some.store_id)) return false;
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
  return true;
}

/** Line filters: `store_id`, `entry.store_id` and `OR` (F9-R5 / P2-1). */
function lineMatches(l: any, where: any): boolean {
  if (where.OR && !where.OR.some((w: any) => lineMatches(l, w))) return false;
  if ('store_id' in where && (l.store_id ?? null) !== where.store_id) return false;
  if (where.entry && 'store_id' in where.entry) {
    const e = ENTRIES.find((x) => x.id === l.entry_id);
    if (e?.store_id !== where.entry.store_id) return false;
  }
  return true;
}

function buildPrisma() {
  const lineIn = (where: any) =>
    LINES.filter(
      (l) =>
        (!where.entry_id?.in || where.entry_id.in.includes(l.entry_id)) &&
        (where.account_id == null || l.account_id === where.account_id) &&
        lineMatches(l, where),
    );
  const sums = (lines: any[]) => ({
    debit_amount: lines.reduce((s, l) => s + l.debit_amount, 0),
    credit_amount: lines.reduce((s, l) => s + l.credit_amount, 0),
  });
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
        const ids = [...new Set(lineIn(where).map((l) => l.account_id))];
        return ids.map((account_id) => ({
          account_id,
          _sum: sums(lineIn(where).filter((l) => l.account_id === account_id)),
        }));
      }),
      aggregate: jest.fn(async ({ where }: any) => ({ _sum: sums(lineIn(where)) })),
      findMany: jest.fn(async ({ where }: any) =>
        lineIn(where).map((l) => ({ ...l, entry: ENTRIES.find((e) => e.id === l.entry_id) })),
      ),
    },
  };
}

const fiscalScope = { getFiscalScope: jest.fn(async () => 'ORGANIZATION' as const) };
const service = () => new AccountingReportsService(buildPrisma() as any, fiscalScope as any);

const asStore = <T>(store_id: number, fn: () => Promise<T>) =>
  RequestContextService.run(
    { organization_id: 1, store_id, user_id: 9, app_type: 'STORE_ADMIN' } as any,
    fn,
  );
const asOrganization = <T>(fn: () => Promise<T>) =>
  RequestContextService.run(
    { organization_id: 1, store_id: null, user_id: 9, app_type: 'ORG_ADMIN' } as any,
    fn,
  );
const balanceOf = (report: any, code: string) =>
  report.assets.accounts
    .concat(report.liabilities.accounts, report.equity.accounts)
    .find((a: any) => a.account_code === code)?.signed_balance;

describe('AccountingReportsService · two stores, one NIT (fiscal_scope ORGANIZATION)', () => {
  it("store A's cumulative balance sheet does not add store B nor the entity", async () => {
    const report: any = await asStore(STORE_A, () =>
      service().getBalanceSheet({ fiscal_period_id: 1 } as any),
    );

    expect(balanceOf(report, '110505')).toBe(1200);
    expect(balanceOf(report, '143505')).toBeUndefined();
    expect(report.assets.total).toBe(1200);
    expect(report.liabilities.total).toBe(0);
    expect(report.equity.accounts_total).toBe(1000);
    expect(report.result_of_the_year.current).toBe(200);
    expect(report.balance_check).toEqual({
      total_assets: 1200,
      total_liabilities_and_equity: 1200,
      difference: 0,
      is_balanced: true,
    });
  });

  it("store B's balance sheet only carries store B", async () => {
    const report: any = await asStore(STORE_B, () =>
      service().getBalanceSheet({ fiscal_period_id: 1 } as any),
    );

    expect(report.assets.total).toBe(6100);
    expect(report.liabilities.total).toBe(400);
    expect(report.equity.total).toBe(5700);
    expect(report.balance_check.is_balanced).toBe(true);
  });

  it("store A's ledger opening balance only includes store A's earlier entries", async () => {
    const report: any = await asStore(STORE_A, () =>
      service().getGeneralLedger({ fiscal_period_id: 1, account_id: 1 } as any),
    );

    expect(report.opening_balance).toBe(1000);
    expect(report.closing_balance).toBe(1200);
  });

  it("store A's trial balance only adds store A's period entries", async () => {
    const report: any = await asStore(STORE_A, () =>
      service().getTrialBalance({ fiscal_period_id: 1 } as any),
    );

    expect(report.totals).toEqual(
      expect.objectContaining({ total_debit: 200, total_credit: 200, is_balanced: true }),
    );
  });

  it("store A's income statement does not add store B's sales", async () => {
    const report: any = await asStore(STORE_A, () =>
      service().getIncomeStatement({ fiscal_period_id: 1 } as any),
    );

    expect(report.revenue.total).toBe(200);
    expect(report.net_income).toBe(200);
  });

  it('the organization consolidated view adds both stores and the entity, and squares', async () => {
    const report: any = await asOrganization(() =>
      service().getBalanceSheet({ fiscal_period_id: 1 } as any),
    );

    // Caja 1000 + 5000 + 200 + 700 + 50; Mercancías 400.
    expect(balanceOf(report, '110505')).toBe(6950);
    expect(report.assets.total).toBe(7350);
    expect(report.liabilities.total).toBe(400);
    expect(report.equity.accounts_total).toBe(6050);
    expect(report.result_of_the_year.current).toBe(900);
    expect(report.balance_check).toEqual({
      total_assets: 7350,
      total_liabilities_and_equity: 7350,
      difference: 0,
      is_balanced: true,
    });
  });
});

/**
 * F9 · F9-R10 (probe 21 repeated): from a store under fiscal_scope
 * ORGANIZATION there is no consolidated view and no filter by another store.
 * Asking for store B (or for every store) from store A still reads only A, in
 * the five reports.
 */
describe('F9-R10 · probe 21 from store A: no consolidated, no other store', () => {
  const foreign = [
    { store_id: STORE_B },
    { store_id: undefined },
    { store_id: 'none' },
  ];

  it.each(foreign)('trial balance with %j still adds only A', async (extra) => {
    const report: any = await asStore(STORE_A, () =>
      service().getTrialBalance({ fiscal_period_id: 1, ...extra } as any),
    );
    expect(report.totals.total_debit).toBe(200);
  });

  it.each(foreign)('income statement with %j: only A (200)', async (extra) => {
    const report: any = await asStore(STORE_A, () =>
      service().getIncomeStatement({ fiscal_period_id: 1, ...extra } as any),
    );
    expect(report.revenue.total).toBe(200);
  });

  it.each(foreign)('balance sheet with %j: only A (1200)', async (extra) => {
    const report: any = await asStore(STORE_A, () =>
      service().getBalanceSheet({ fiscal_period_id: 1, ...extra } as any),
    );
    expect(report.assets.total).toBe(1200);
  });

  it.each(foreign)('general ledger with %j: only A lines', async (extra) => {
    const report: any = await asStore(STORE_A, () =>
      service().getGeneralLedger({ fiscal_period_id: 1, account_id: 1, ...extra } as any),
    );
    expect(report.lines.map((l: any) => l.entry_id)).toEqual([3]);
    expect(report.lines.every((l: any) => l.store?.id === STORE_A)).toBe(true);
  });

  it('A and B each read their own sales; only the organization adds both', async () => {
    const a: any = await asStore(STORE_A, () => service().getIncomeStatement({ fiscal_period_id: 1 } as any));
    const b: any = await asStore(STORE_B, () => service().getIncomeStatement({ fiscal_period_id: 1 } as any));
    const org: any = await asOrganization(() => service().getIncomeStatement({ fiscal_period_id: 1 } as any));
    expect(a.revenue.total).toBe(200);
    expect(b.revenue.total).toBe(700);
    expect(org.revenue.total).toBe(900);
  });
});

/**
 * F9-R5 / P2-1: a line may carry its own store (M5a). The store of a line is
 * `COALESCE(line.store_id, entry.store_id)`, also in the store's reports:
 *   Asiento 98 (cabecera A): Caja 300 (línea A) + Caja 900 (línea B) / Ventas 1200 (sin tienda → A)
 *   Asiento 97 (cabecera B): Mercancías 60 (línea A) / Proveedores 60 (sin tienda → B)
 */
describe('AccountingReportsService · lines with their own store (F9-R5)', () => {
  const added_lines: any[] = [];
  beforeAll(() => {
    entry(98, STORE_A, 1, '2027-01-20', []);
    entry(97, STORE_B, 1, '2027-01-21', []);
    const line = (entry_id: number, account_id: number, debit_amount: number, credit_amount: number, store_id: number | null) => {
      const l = { id: LINES.length + 1, entry_id, account_id, debit_amount, credit_amount, store_id, description: null, third_party_name: null };
      LINES.push(l);
      added_lines.push(l);
    };
    line(98, 1, 300, 0, STORE_A);
    line(98, 1, 900, 0, STORE_B);
    line(98, 5, 0, 1200, null);
    line(97, 2, 60, 0, STORE_A);
    line(97, 3, 0, 60, null);
  });
  afterAll(() => {
    for (const id of [97, 98]) ENTRIES.splice(ENTRIES.findIndex((e) => e.id === id), 1);
    for (const l of added_lines) LINES.splice(LINES.indexOf(l), 1);
  });

  const tb = (store_id: number) =>
    asStore(store_id, () => service().getTrialBalance({ fiscal_period_id: 1 } as any));
  const debitOf = (report: any, code: string) =>
    report.accounts.find((a: any) => a.account_code === code)?.total_debit ?? 0;
  const creditOf = (report: any, code: string) =>
    report.accounts.find((a: any) => a.account_code === code)?.total_credit ?? 0;

  it('store A never adds store B’s line inside an entry headed by A, and adds its own line inside B’s entry', async () => {
    const a = await tb(STORE_A);
    expect(debitOf(a, '110505')).toBe(200 + 300); // never the 900 of B
    expect(creditOf(a, '413595')).toBe(200 + 1200);
    expect(debitOf(a, '143505')).toBe(60);
    expect(creditOf(a, '220505')).toBe(0); // the counterpart of 97 is B's
  });

  it('store B reads its line inside A’s entry and not A’s line inside its own', async () => {
    const b = await tb(STORE_B);
    expect(debitOf(b, '110505')).toBe(700 + 900);
    expect(debitOf(b, '143505')).toBe(400);
    expect(creditOf(b, '220505')).toBe(400 + 60);
    expect(creditOf(b, '413595')).toBe(700);
  });

  it('A + B + entity still add up to the organization view', async () => {
    const [a, b, org] = await Promise.all([
      tb(STORE_A),
      tb(STORE_B),
      asOrganization(() => service().getTrialBalance({ fiscal_period_id: 1 } as any)),
    ]);
    // entity entry 6 (Caja 50) is only in the organization view
    expect(debitOf(a, '110505') + debitOf(b, '110505') + 50).toBe(debitOf(org, '110505'));
    expect(debitOf(a, '143505') + debitOf(b, '143505')).toBe(debitOf(org, '143505'));
  });
});

describe('Libro auxiliar por cuenta · cada fecha corta por sí sola (D3)', () => {
  const ledger = (query: Record<string, string>) => {
    const prisma: any = buildPrisma();
    prisma.chart_of_accounts.findFirst = jest.fn(async () => ACCOUNTS[0]);
    prisma.chart_of_accounts.findMany = jest.fn(async () => []);
    // Este reporte filtra las líneas por `account_id: { in }`.
    const findLines = prisma.accounting_entry_lines.findMany;
    prisma.accounting_entry_lines.findMany = jest.fn(({ where }: any) =>
      findLines({ where: { ...where, account_id: where.account_id.in[0] } }),
    );
    return asStore(STORE_A, () =>
      new AccountingReportsService(prisma, fiscalScope as any).getSubsidiaryLedgerByAccountRange({
        account_code: '110505',
        ...query,
      } as any),
    ) as Promise<any>;
  };

  it.each([
    ['solo hasta', { date_to: '2026-12-31' }, 1000],
    ['solo desde', { date_from: '2027-01-01' }, 200],
    ['ambas', { date_from: '2026-12-01', date_to: '2026-12-31' }, 1000],
    ['ninguna', {}, 1200],
  ])('%s', async (_name, query, total) => {
    expect((await ledger(query as any)).grand_total.total_debit).toBe(total);
  });
});

describe('Libro auxiliar por tercero · cada fecha corta por sí sola', () => {
  it.each([
    ['solo hasta', { date_to: '2026-12-31' }, { lte: new Date('2026-12-31') }],
    ['solo desde', { date_from: '2027-01-01' }, { gte: new Date('2027-01-01') }],
    ['ninguna', {}, undefined],
  ])('%s', async (_name, query, expected) => {
    const prisma: any = buildPrisma();
    prisma.accounting_entries.findMany = jest.fn(async () => []);
    await asStore(STORE_A, () =>
      new AccountingReportsService(prisma, fiscalScope as any).getSubsidiaryLedgerByThirdParty({
        third_party_type: 'supplier',
        third_party_id: 1,
        ...query,
      } as any),
    );
    const { where } = prisma.accounting_entries.findMany.mock.calls[0][0];
    const own = where.entry_date ?? where.AND?.find((w: any) => w.entry_date)?.entry_date;
    expect(own).toEqual(expected);
  });
});

describe('Estado de resultados y balance de prueba · cada fecha corta por sí sola', () => {
  it.each([
    ['solo hasta', { date_to: '2027-01-15' }, { lte: d('2027-01-15') }],
    ['solo desde', { date_from: '2027-01-10' }, { gte: d('2027-01-10') }],
    ['ninguna', {}, undefined],
  ])('%s', async (_name, query, expected) => {
    for (const report of ['getIncomeStatement', 'getTrialBalance'] as const) {
      const prisma: any = buildPrisma();
      await asStore<unknown>(STORE_A, () =>
        new AccountingReportsService(prisma, fiscalScope as any)[report]({
          fiscal_period_id: 1,
          ...query,
        } as any),
      );
      const { where } = prisma.accounting_entries.findMany.mock.calls[0][0];
      const own = where.entry_date ?? where.AND?.find((w: any) => w.entry_date)?.entry_date;
      expect(own).toEqual(expected);
    }
  });
});
