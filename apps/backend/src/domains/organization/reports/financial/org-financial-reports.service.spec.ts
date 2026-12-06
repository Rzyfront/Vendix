import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { RequestContextService } from '../../../../common/context/request-context.service';
import { OrgFinancialReportQueryDto } from '../dto/org-financial-report-query.dto';
import { OrgFinancialReportsService } from './org-financial-reports.service';

/**
 * F9 · T9.2: financial reports of the organization by establishment and
 * consolidated. The in-memory Prisma below evaluates the real `where` the
 * service builds (relations, OR, in/gte/lte/lt), so the property «each store +
 * «Sin establecimiento» = consolidated» is checked on the actual filters.
 */

type Row = Record<string, any>;

const OPERATORS = new Set(['in', 'gte', 'lte', 'lt', 'gt', 'not', 'equals']);

function cmp(value: any): any {
  return value instanceof Date ? value.getTime() : value;
}

function matchOps(value: any, ops: Row): boolean {
  return Object.entries(ops).every(([op, arg]) => {
    switch (op) {
      case 'in':
        return (arg as any[]).includes(value);
      case 'gte':
        return cmp(value) >= cmp(arg);
      case 'lte':
        return cmp(value) <= cmp(arg);
      case 'lt':
        return cmp(value) < cmp(arg);
      case 'gt':
        return cmp(value) > cmp(arg);
      case 'equals':
        return cmp(value) === cmp(arg);
      case 'not':
        return cmp(value) !== cmp(arg);
      default:
        throw new Error(`unsupported operator ${op}`);
    }
  });
}

function matches(record: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') {
      return (Array.isArray(cond) ? cond : [cond]).every((w) => matches(record, w));
    }
    if (key === 'OR') return (cond as Row[]).some((w) => matches(record, w));
    const value = record[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const keys = Object.keys(cond);
      if (keys.length > 0 && keys.every((k) => OPERATORS.has(k))) {
        return matchOps(value, cond);
      }
      // Relation filter.
      return value != null && matches(value, cond);
    }
    return cmp(value) === cmp(cond);
  });
}

interface Dataset {
  fiscal_scope: 'ORGANIZATION' | 'STORE';
  stores: Row[];
  periods: Row[];
  accounts: Row[];
  entities: Row[];
  entries: Row[];
  /** [entry_id, account_id, debit, credit, line_store_id?] */
  lines: Array<[number, number, number, number, (number | null)?]>;
}

function buildService(data: Dataset) {
  const periods = data.periods;
  const entries: Row[] = data.entries.map((e) => ({
    ...e,
    fiscal_period: periods.find((p) => p.id === e.fiscal_period_id),
    store: data.stores.find((s) => s.id === e.store_id) ?? null,
  }));
  const entryById = (id: number): Row => {
    const entry = entries.find((e) => e.id === id);
    if (!entry) throw new Error(`dataset line points to missing entry ${id}`);
    return entry;
  };
  const lines = data.lines.map(([entry_id, account_id, debit, credit, store_id], i) => ({
    id: i + 1,
    entry_id,
    account_id,
    debit_amount: debit,
    credit_amount: credit,
    store_id: store_id ?? null,
    description: null,
    third_party_name: null,
    entry: entryById(entry_id),
    store: data.stores.find((s) => s.id === store_id) ?? null,
  }));

  const orgPrisma: any = {
    fiscal_periods: {
      findFirst: jest.fn(async ({ where }) => periods.find((p) => matches(p, where)) ?? null),
    },
    stores: {
      findFirst: jest.fn(async ({ where }) => data.stores.find((s) => matches(s, where)) ?? null),
    },
    chart_of_accounts: {
      findMany: jest.fn(async ({ where }) => data.accounts.filter((a) => matches(a, where))),
      findFirst: jest.fn(async ({ where }) => data.accounts.find((a) => matches(a, where)) ?? null),
    },
    accounting_entries: {
      findMany: jest.fn(async ({ where }) => entries.filter((e) => matches(e, where))),
    },
    accounting_entry_lines: {
      groupBy: jest.fn(async ({ where }) => {
        const by = new Map<number, { debit: number; credit: number }>();
        for (const l of lines.filter((x) => matches(x, where))) {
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
      aggregate: jest.fn(async ({ where }) => {
        const picked = lines.filter((x) => matches(x, where));
        return {
          _sum: {
            debit_amount: picked.reduce((s, l) => s + l.debit_amount, 0),
            credit_amount: picked.reduce((s, l) => s + l.credit_amount, 0),
          },
        };
      }),
      findMany: jest.fn(async ({ where }) =>
        lines
          .filter((x) => matches(x, where))
          .sort((a, b) => cmp(a.entry.entry_date) - cmp(b.entry.entry_date) || a.id - b.id),
      ),
    },
  };
  const prisma: any = {
    withoutScope: () => ({
      accounting_entities: {
        findFirst: jest.fn(async ({ where }) => data.entities.find((e) => matches(e, where)) ?? null),
      },
    }),
  };
  const fiscalScope: any = {
    requireFiscalScope: jest.fn(async () => data.fiscal_scope),
    findFiscalAccountingEntityId: jest.fn(async ({ store_id }) => {
      const entity = data.entities.find((e) =>
        data.fiscal_scope === 'ORGANIZATION' || store_id == null
          ? e.store_id == null
          : e.store_id === store_id,
      );
      return entity?.id ?? null;
    }),
    findAccountingEntityDescription: jest.fn(async (id: number) => {
      const e = data.entities.find((x) => x.id === id);
      return e ? { id: e.id, name: e.name, tax_id: e.tax_id } : null;
    }),
  };
  return new OrgFinancialReportsService(prisma, orgPrisma, fiscalScope);
}

const asOrg = <T>(fn: () => Promise<T>) =>
  RequestContextService.run(
    { user_id: 1, organization_id: 1, is_owner: true, is_super_admin: false } as any,
    fn,
  );

const NOV = { start_date: new Date('2026-11-01'), end_date: new Date('2026-11-30') };
const OCT = { start_date: new Date('2026-10-01'), end_date: new Date('2026-10-31') };
const ACCOUNTS = [
  { id: 1, code: '110505', name: 'Caja general', account_type: 'asset', nature: 'debit' },
  { id: 2, code: '413505', name: 'Ventas', account_type: 'revenue', nature: 'credit' },
  { id: 3, code: '510506', name: 'Sueldos', account_type: 'expense', nature: 'debit' },
  { id: 4, code: '310505', name: 'Capital', account_type: 'equity', nature: 'credit' },
  { id: 5, code: '830505', name: 'Bienes recibidos en arriendo', account_type: 'asset', nature: 'debit' },
  { id: 6, code: '930505', name: 'Contra de orden', account_type: 'liability', nature: 'credit' },
];

/** Organization D: fiscal_scope ORGANIZATION, stores Norte and Sur. */
const ORG_D: Dataset = {
  fiscal_scope: 'ORGANIZATION',
  stores: [
    { id: 11, name: 'Tienda Norte' },
    { id: 12, name: 'Tienda Sur' },
  ],
  periods: [
    { id: 5, name: 'Noviembre 2026', accounting_entity_id: 10, ...NOV },
    { id: 4, name: 'Octubre 2026', accounting_entity_id: 10, ...OCT },
  ],
  accounts: ACCOUNTS,
  entities: [
    { id: 10, organization_id: 1, store_id: null, name: 'Comercial D SAS', tax_id: '900123456-7' },
    { id: 99, organization_id: 1, store_id: null, name: 'Otra', tax_id: '1' },
  ],
  entries: [
    // Norte sale.
    { id: 1, store_id: 11, accounting_entity_id: 10, fiscal_period_id: 5, status: 'posted', entry_date: new Date('2026-11-05') },
    // Sur sale.
    { id: 2, store_id: 12, accounting_entity_id: 10, fiscal_period_id: 5, status: 'posted', entry_date: new Date('2026-11-06') },
    // Organization expense (no store).
    { id: 3, store_id: null, accounting_entity_id: 10, fiscal_period_id: 5, status: 'posted', entry_date: new Date('2026-11-07') },
    // Norte header, one line that belongs to Sur (M5a).
    { id: 4, store_id: 11, accounting_entity_id: 10, fiscal_period_id: 5, status: 'posted', entry_date: new Date('2026-11-08') },
    // Sur pays more than it holds: credit balance on cash.
    { id: 5, store_id: 12, accounting_entity_id: 10, fiscal_period_id: 5, status: 'posted', entry_date: new Date('2026-11-09') },
    // Memorandum accounts of the organization.
    { id: 6, store_id: null, accounting_entity_id: 10, fiscal_period_id: 5, status: 'posted', entry_date: new Date('2026-11-10') },
    // Draft: never read.
    { id: 7, store_id: 11, accounting_entity_id: 10, fiscal_period_id: 5, status: 'draft', entry_date: new Date('2026-11-11') },
    // October (cumulative balance sheet, opening balance).
    { id: 8, store_id: 11, accounting_entity_id: 10, fiscal_period_id: 4, status: 'posted', entry_date: new Date('2026-10-02') },
    // Voided entry and its reversal: net zero.
    { id: 9, store_id: 11, accounting_entity_id: 10, fiscal_period_id: 5, status: 'voided', entry_date: new Date('2026-11-12') },
    { id: 10, store_id: 11, accounting_entity_id: 10, fiscal_period_id: 5, status: 'posted', entry_date: new Date('2026-11-13') },
    // Another entity of the same organization: never in D's books.
    { id: 11, store_id: 11, accounting_entity_id: 99, fiscal_period_id: 5, status: 'posted', entry_date: new Date('2026-11-14') },
  ],
  lines: [
    [1, 1, 100, 0], [1, 2, 0, 100],
    [2, 1, 50, 0], [2, 2, 0, 50],
    [3, 3, 30, 0], [3, 1, 0, 30],
    [4, 3, 20, 0, 12], [4, 1, 0, 20],
    [5, 3, 80, 0], [5, 1, 0, 80],
    [6, 5, 500, 0], [6, 6, 0, 500],
    [7, 3, 999, 0], [7, 1, 0, 999],
    [8, 1, 10, 0], [8, 4, 0, 10],
    [9, 1, 5, 0], [9, 2, 0, 5],
    [10, 2, 5, 0], [10, 1, 0, 5],
    [11, 1, 7777, 0], [11, 2, 0, 7777],
  ],
};

const VIEWS: Array<number | 'none'> = [11, 12, 'none'];
const query = (store_id?: number | 'none', extra: Row = {}) =>
  ({ fiscal_period_id: 5, ...(store_id !== undefined && { store_id }), ...extra }) as any;

function byCode(rows: Row[], field: string): Record<string, number> {
  return Object.fromEntries(rows.map((r) => [r.account_code, r[field]]));
}

function addMaps(maps: Array<Record<string, number>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of maps) {
    for (const [k, v] of Object.entries(m)) out[k] = Math.round(((out[k] ?? 0) + v) * 100) / 100;
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== 0));
}

const nonZero = (m: Record<string, number>) =>
  Object.fromEntries(Object.entries(m).filter(([, v]) => v !== 0));

describe('OrgFinancialReportsService · F9 (organization ORGANIZATION)', () => {
  const service = buildService(ORG_D);

  describe('F9-R3: Norte + Sur + «Sin establecimiento» = consolidado, figure by figure', () => {
    it('trial balance (debits, credits and balance per account)', async () => {
      const all = await asOrg(() => service.getTrialBalance(query()));
      const parts = await Promise.all(VIEWS.map((v) => asOrg(() => service.getTrialBalance(query(v)))));
      for (const field of ['total_debit', 'total_credit', 'balance']) {
        expect(addMaps(parts.map((p) => byCode(p.accounts, field)))).toEqual(
          nonZero(byCode(all.accounts, field)),
        );
      }
      expect(parts.reduce((s, p) => s + p.totals.total_debit, 0)).toBeCloseTo(all.totals.total_debit, 2);
      expect(all.totals.is_balanced).toBe(true);
    });

    it('income statement (revenue, expenses and net income)', async () => {
      const all = await asOrg(() => service.getIncomeStatement(query()));
      const parts = await Promise.all(VIEWS.map((v) => asOrg(() => service.getIncomeStatement(query(v)))));
      expect(parts.reduce((s, p) => s + p.revenue.total, 0)).toBeCloseTo(all.revenue.total, 2);
      expect(parts.reduce((s, p) => s + p.expenses.total, 0)).toBeCloseTo(all.expenses.total, 2);
      expect(parts.reduce((s, p) => s + p.net_income, 0)).toBeCloseTo(all.net_income, 2);
      // 150 sales (the voided 5 nets with its reversal) − 130 expenses.
      expect(all.revenue.total).toBe(150);
      expect(all.expenses.total).toBe(130);
      expect(all.net_income).toBe(20);
    });

    it('balance sheet (cumulative sections and totals)', async () => {
      const all = await asOrg(() => service.getBalanceSheet(query()));
      const parts = await Promise.all(VIEWS.map((v) => asOrg(() => service.getBalanceSheet(query(v)))));
      for (const key of ['assets', 'liabilities'] as const) {
        expect(parts.reduce((s, p) => s + p[key].total, 0)).toBeCloseTo(all[key].total, 2);
        expect(addMaps(parts.map((p) => byCode(p[key].accounts, 'signed_balance')))).toEqual(
          nonZero(byCode(all[key].accounts, 'signed_balance')),
        );
      }
      expect(parts.reduce((s, p) => s + p.equity.total, 0)).toBeCloseTo(all.equity.total, 2);
      expect(all.balance_check.is_balanced).toBe(true);
      // October's capital is in the cumulative balance sheet.
      expect(byCode(all.equity.accounts, 'signed_balance')['310505']).toBe(10);
    });

    it('general ledger of cash (opening, movements and closing)', async () => {
      const all = await asOrg(() => service.getGeneralLedger(query(undefined, { account_id: 1 })));
      const parts = await Promise.all(
        VIEWS.map((v) => asOrg(() => service.getGeneralLedger(query(v, { account_id: 1 })))),
      );
      expect(parts.reduce((s, p) => s + p.opening_balance, 0)).toBeCloseTo(all.opening_balance, 2);
      expect(parts.reduce((s, p) => s + p.totals.total_debit, 0)).toBeCloseTo(all.totals.total_debit, 2);
      expect(parts.reduce((s, p) => s + p.totals.total_credit, 0)).toBeCloseTo(all.totals.total_credit, 2);
      expect(parts.reduce((s, p) => s + p.closing_balance, 0)).toBeCloseTo(all.closing_balance, 2);
      expect(parts.reduce((s, p) => s + p.lines.length, 0)).toBe(all.lines.length);
    });
  });

  it('F9-R5: a line with its own store counts in that store, the rest of the entry in the header store', async () => {
    const norte = await asOrg(() => service.getTrialBalance(query(11)));
    const sur = await asOrg(() => service.getTrialBalance(query(12)));
    // Entry 4: header Norte, expense line belongs to Sur.
    expect(byCode(norte.accounts, 'total_debit')['510506']).toBeUndefined();
    expect(byCode(sur.accounts, 'total_debit')['510506']).toBe(100);
    expect(byCode(norte.accounts, 'total_credit')['110505']).toBe(25);
  });

  it('F9-R11: organization entries (no store) only in «Sin establecimiento» and «Todos», never inside a store', async () => {
    const none = await asOrg(() => service.getTrialBalance(query('none')));
    expect(byCode(none.accounts, 'total_debit')).toEqual({
      '110505': 0,
      '510506': 30,
      '830505': 500,
      '930505': 0,
    });
    for (const store of [11, 12]) {
      const view = await asOrg(() => service.getTrialBalance(query(store)));
      expect(view.accounts.map((a) => a.account_code)).not.toContain('830505');
    }
  });

  it('F9-R8: a credit balance on an asset is negative, never in absolute value', async () => {
    const sur = await asOrg(() => service.getBalanceSheet(query(12)));
    // Sur cash: +50 sale − 80 paid = −30.
    expect(byCode(sur.assets.accounts, 'signed_balance')['110505']).toBe(-30);
    expect(sur.assets.total).toBe(-30);
  });

  it('F9-R9: memorandum accounts go in their own section and never change the totals', async () => {
    const all = await asOrg(() => service.getBalanceSheet(query()));
    expect(all.memorandum_accounts.accounts.map((a) => a.account_code)).toEqual(['830505', '930505']);
    expect(all.memorandum_accounts.total_debit).toBe(500);
    const codes = [...all.assets.accounts, ...all.liabilities.accounts, ...all.equity.accounts].map(
      (a) => a.account_code,
    );
    expect(codes).not.toContain('830505');
    expect(codes).not.toContain('930505');
    // Cash 125 (110+50 −30−20−80 +... ) and nothing of the 500 of memorandum.
    expect(all.assets.total).toBe(byCode(all.assets.accounts, 'signed_balance')['110505']);
    // The trial balance does list them, complete (R3).
    const tb = await asOrg(() => service.getTrialBalance(query()));
    expect(tb.accounts.map((a) => a.account_code)).toEqual(
      expect.arrayContaining(['830505', '930505']),
    );
  });

  it('F9-R1 / F9-R7 / F9-R13: titles name the store or the entity with its NIT, never an id', async () => {
    const norte = await asOrg(() => service.getIncomeStatement(query(11)));
    expect(norte.meta).toMatchObject({
      scope: 'establishment',
      establishment: 'store',
      store_name: 'Tienda Norte',
      title: 'Estado de resultados por establecimiento — Tienda Norte',
    });
    const bs = await asOrg(() => service.getBalanceSheet(query(12)));
    expect(bs.meta.title).toBe('Estado de situación por establecimiento (de gestión) — Tienda Sur');
    const none = await asOrg(() => service.getTrialBalance(query('none')));
    expect(none.meta).toMatchObject({
      scope: 'establishment',
      establishment: 'none',
      store_name: null,
      title: 'Balance de prueba por establecimiento — Sin establecimiento (organización)',
    });
    const all = await asOrg(() => service.getIncomeStatement(query()));
    expect(all.meta).toMatchObject({
      scope: 'entity',
      establishment: 'all',
      entity_name: 'Comercial D SAS',
      entity_tax_id: '900123456-7',
      scope_label: 'Consolidado de la entidad (NIT 900123456-7)',
      title: 'Estado de resultados — Comercial D SAS (NIT 900123456-7)',
    });
    for (const meta of [norte.meta, bs.meta, none.meta, all.meta]) {
      expect(`${meta.title} ${meta.scope_label}`).not.toMatch(/#\d|\bid\b|\b1[0-2]\b|\b99\b/);
    }
  });

  it('another entity of the organization never enters the entity books; drafts are never read', async () => {
    const all = await asOrg(() => service.getTrialBalance(query()));
    expect(all.totals.total_debit).toBeLessThan(7777);
    expect(byCode(all.accounts, 'total_debit')['510506']).toBe(130);
  });

  it('a store of another organization is rejected (404), not silently read', async () => {
    await expect(asOrg(() => service.getTrialBalance(query(555)))).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'ORG_STORE_001' }),
    });
  });
});

/** Organization E: fiscal_scope STORE, one NIT per store. */
const ORG_E: Dataset = {
  fiscal_scope: 'STORE',
  stores: [
    { id: 21, name: 'Tienda Centro' },
    { id: 22, name: 'Tienda Playa' },
  ],
  periods: [
    { id: 5, name: 'Noviembre 2026', accounting_entity_id: 30, ...NOV },
    { id: 6, name: 'Noviembre 2026', accounting_entity_id: 31, ...NOV },
  ],
  accounts: [
    { id: 1, code: '413505', name: 'Ventas', account_type: 'revenue', nature: 'credit', accounting_entity_id: 30 },
    { id: 2, code: '110505', name: 'Caja', account_type: 'asset', nature: 'debit', accounting_entity_id: 30 },
    { id: 3, code: '413505', name: 'Ventas', account_type: 'revenue', nature: 'credit', accounting_entity_id: 31 },
    { id: 4, code: '110505', name: 'Caja', account_type: 'asset', nature: 'debit', accounting_entity_id: 31 },
  ],
  entities: [
    { id: 30, organization_id: 1, store_id: 21, name: 'Centro SAS', tax_id: '800111222-1' },
    { id: 31, organization_id: 1, store_id: 22, name: 'Playa SAS', tax_id: '800333444-2' },
  ],
  entries: [
    { id: 1, store_id: 21, accounting_entity_id: 30, fiscal_period_id: 5, status: 'posted', entry_date: new Date('2026-11-05') },
    { id: 2, store_id: 22, accounting_entity_id: 31, fiscal_period_id: 6, status: 'posted', entry_date: new Date('2026-11-06') },
  ],
  lines: [
    [1, 2, 100, 0], [1, 1, 0, 100],
    [2, 4, 40, 0], [2, 3, 0, 40],
  ],
};

describe('OrgFinancialReportsService · F9 (organization STORE, several NIT)', () => {
  const service = buildService(ORG_E);

  it('F9-R1: without filter it is the «Consolidación (de gestión)» of every NIT, rows added by code', async () => {
    const all = await asOrg(() => service.getIncomeStatement(query()));
    expect(all.meta).toMatchObject({
      scope: 'management_consolidated',
      scope_label: 'Consolidación (de gestión)',
      title: 'Estado de resultados — Consolidación (de gestión)',
    });
    expect(all.revenue.total).toBe(140);
    expect(all.revenue.accounts).toHaveLength(1);
  });

  it('F9-R1: the NIT filter uses accounting_entity_id and reads only that entity', async () => {
    const playa = await asOrg(() =>
      service.getIncomeStatement(query(undefined, { fiscal_period_id: 6, accounting_entity_id: 31 })),
    );
    expect(playa.revenue.total).toBe(40);
    expect(playa.meta).toMatchObject({
      scope: 'entity',
      title: 'Estado de resultados — Playa SAS (NIT 800333444-2)',
    });
  });

  it('a store is its own NIT: the store filter reads its entity, whatever period of the same dates was picked', async () => {
    const centro = await asOrg(() => service.getIncomeStatement(query(21, { fiscal_period_id: 6 })));
    expect(centro.revenue.total).toBe(100);
    expect(centro.meta.scope).toBe('entity');
    expect(centro.meta.entity_tax_id).toBe('800111222-1');
  });
});

describe('OrgFinancialReportQueryDto · store_id (F9-R2)', () => {
  const parse = (raw: Row) => {
    const dto = plainToInstance(OrgFinancialReportQueryDto, raw);
    return { dto, errors: validateSync(dto) };
  };

  it('accepts a store, «none» and no filter', () => {
    expect(parse({ fiscal_period_id: '5', store_id: '11' })).toMatchObject({ dto: { store_id: 11 }, errors: [] });
    expect(parse({ fiscal_period_id: '5', store_id: 'none' })).toMatchObject({ dto: { store_id: 'none' }, errors: [] });
    expect(parse({ fiscal_period_id: '5' }).errors).toEqual([]);
  });

  it('rejects anything else', () => {
    expect(parse({ fiscal_period_id: '5', store_id: 'todas' }).errors).toHaveLength(1);
    expect(parse({ fiscal_period_id: '5', store_id: '-3' }).errors).toHaveLength(1);
  });
});
