import { VendixHttpException } from '../../../../common/errors';
import { AccountingReportsService } from './accounting-reports.service';

/**
 * Tests `AccountingReportsService.resolveFiscalPeriod` (QUI-722).
 *
 * The helper is private; we cast the service to `any` and call
 * directly. This keeps the test focused on the inference contract
 * without hauling in the rest of the report machinery.
 *
 * Cases:
 *   1. Explicit `fiscal_period_id` is returned as-is (no inference).
 *   2. Omitted + both dates that fall inside ONE open period → returns
 *      that period's id and emits a log line.
 *   3. Omitted + dates that match ZERO open periods → 400.
 *   4. Omitted + dates that match MULTIPLE periods → 400 (refuse to
 *      silently pick one).
 *   5. Omitted + only date_from (no date_to) → 400 with accionable
 *      message.
 *   6. Omitted + no dates → 400.
 *   7. Explicit but invalid `fiscal_period_id` → the subsequent
 *      `validateFiscalPeriod` call 400s, and the ID IS the one the
 *      caller passed (no silent override).
 */
describe('AccountingReportsService.resolveFiscalPeriod (QUI-722)', () => {
  const buildService = (overrides: any = {}) => {
    const prisma = {
      fiscal_periods: {
        findFirst: overrides.findFirst ?? jest.fn(),
        findMany: overrides.findMany ?? jest.fn().mockResolvedValue([]),
      },
      accounting_entries: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      accounting_entry_lines: {
        groupBy: jest.fn().mockResolvedValue([]),
      },
      chart_of_accounts: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = new AccountingReportsService(
      prisma as any,
      { getFiscalScope: jest.fn().mockResolvedValue('STORE') } as any,
    );
    return { service, prisma };
  };

  const callResolve = (service: AccountingReportsService, query: any) =>
    (service as any).resolveFiscalPeriod(query);

  it('returns the explicit fiscal_period_id without inference', async () => {
    const { service } = buildService();
    const id = await callResolve(service, { fiscal_period_id: 42 });
    expect(id).toBe(42);
  });

  it('infers the period when both dates are explicit and one period matches', async () => {
    const { service, prisma } = buildService({
      findMany: jest.fn().mockResolvedValue([
        {
          id: 7,
          name: 'Septiembre 2026',
          start_date: new Date('2026-09-01'),
          end_date: new Date('2026-09-30'),
        },
      ]),
    });
    const id = await callResolve(service, {
      date_from: '2026-09-01',
      date_to: '2026-09-30',
    });
    expect(id).toBe(7);
    expect(prisma.fiscal_periods.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          start_date: { lte: expect.any(Date) },
          end_date: { gte: expect.any(Date) },
          status: 'open',
        }),
      }),
    );
  });

  it('throws when no open period contains the requested range', async () => {
    const { service } = buildService({
      findMany: jest.fn().mockResolvedValue([]),
    });
    await expect(
      callResolve(service, {
        date_from: '2030-01-01',
        date_to: '2030-01-31',
      }),
    ).rejects.toThrow(VendixHttpException);
  });

  it('throws when multiple periods match (refuses silent choice)', async () => {
    const { service } = buildService({
      findMany: jest.fn().mockResolvedValue([
        {
          id: 1,
          name: 'period-A',
          start_date: new Date('2026-01-01'),
          end_date: new Date('2026-12-31'),
        },
        {
          id: 2,
          name: 'period-B',
          start_date: new Date('2026-06-01'),
          end_date: new Date('2026-12-31'),
        },
      ]),
    });
    await expect(
      callResolve(service, {
        date_from: '2026-07-01',
        date_to: '2026-07-31',
      }),
    ).rejects.toThrow(VendixHttpException);
  });

  it('throws with accionable message when only date_from is given', async () => {
    const { service } = buildService();
    await expect(
      callResolve(service, { date_from: '2026-09-01' }),
    ).rejects.toThrow(/Provide fiscal_period_id/);
  });

  it('throws with accionable message when only date_to is given', async () => {
    const { service } = buildService();
    await expect(
      callResolve(service, { date_to: '2026-09-30' }),
    ).rejects.toThrow(/Provide fiscal_period_id/);
  });

  it('throws with accionable message when no dates and no fiscal_period_id', async () => {
    const { service } = buildService();
    await expect(callResolve(service, {})).rejects.toThrow(VendixHttpException);
  });

  it('infers status=open only (closed periods are ignored)', async () => {
    // findMany is called with status: 'open' in the where clause.
    // Even if the DB had a matching CLOSED period, it's not returned.
    const { service, prisma } = buildService({
      findMany: jest.fn().mockResolvedValue([]),
    });
    await expect(
      callResolve(service, {
        date_from: '2026-09-01',
        date_to: '2026-09-30',
      }),
    ).rejects.toThrow();
    expect(prisma.fiscal_periods.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: 'open' }),
      }),
    );
  });
});

/**
 * FT2 · TT2.4 (RT4.1): libro auxiliar por cuenta (con subcuentas) y por
 * tercero, combinables. Saldo inicial + movimientos con su documento origen +
 * saldo final; final = inicial + débitos − créditos según la naturaleza.
 */
describe('AccountingReportsService.getAuxiliaryLedger (FT2 · RT4.1)', () => {
  const { RequestContextService } = require('../../../../common/context/request-context.service');

  const ACCOUNTS = [
    { id: 1, code: '1305', name: 'Clientes', nature: 'debit' },
    { id: 2, code: '130505', name: 'Clientes nacionales', nature: 'debit' },
    { id: 3, code: '2205', name: 'Proveedores nacionales', nature: 'credit' },
    { id: 4, code: '4135', name: 'Comercio', nature: 'credit' },
    { id: 5, code: '5205', name: 'Gastos de personal (ventas)', nature: 'debit' },
    { id: 6, code: '5105', name: 'Gastos de personal (administración)', nature: 'debit' },
    { id: 7, code: '2505', name: 'Salarios por pagar', nature: 'credit' },
  ];
  const ENTRIES: Record<number, any> = {
    10: { id: 10, entry_number: 'AS-0010', entry_date: new Date('2025-12-15'), status: 'posted', description: 'Venta 2025', entry_type: 'auto_invoice', source_type: null, source_id: null, source_document_type: 'invoice', source_document_id: 501, source_reference: 'FE-1000', reversal_of_entry_id: null, store: { id: 70, name: 'Centro' } },
    11: { id: 11, entry_number: 'AS-0011', entry_date: new Date('2026-02-10'), status: 'posted', description: 'Venta', entry_type: 'auto_invoice', source_type: null, source_id: null, source_document_type: 'invoice', source_document_id: 502, source_reference: 'FE-1045', reversal_of_entry_id: null, store: { id: 70, name: 'Centro' } },
    12: { id: 12, entry_number: 'AS-0012', entry_date: new Date('2026-03-05'), status: 'posted', description: 'Pago cliente', entry_type: 'manual', source_type: null, source_id: null, source_document_type: null, source_document_id: null, source_reference: null, reversal_of_entry_id: null, store: { id: 70, name: 'Centro' } },
    13: { id: 13, entry_number: 'AS-0013', entry_date: new Date('2026-04-01'), status: 'posted', description: 'Compra', entry_type: 'manual', source_type: null, source_id: null, source_document_type: null, source_document_id: null, source_reference: null, reversal_of_entry_id: null, store: { id: 70, name: 'Centro' } },
    14: { id: 14, entry_number: 'AS-0014', entry_date: new Date('2026-05-01'), status: 'draft', description: 'Borrador', entry_type: 'manual', source_type: null, source_id: null, source_document_type: null, source_document_id: null, source_reference: null, reversal_of_entry_id: null, store: { id: 70, name: 'Centro' } },
    // FV6 fix1: causación de nómina de marzo, cada línea con el centro del empleado.
    16: { id: 16, entry_number: 'AS-0016', entry_date: new Date('2026-03-31'), status: 'posted', description: 'Causación nómina', entry_type: 'auto_payroll', source_type: null, source_id: null, source_document_type: null, source_document_id: null, source_reference: null, reversal_of_entry_id: null, store: { id: 70, name: 'Centro' } },
    15: { id: 15, entry_number: 'AS-0015', entry_date: new Date('2026-08-01'), status: 'posted', description: 'Fuera de rango', entry_type: 'manual', source_type: null, source_id: null, source_document_type: null, source_document_id: null, source_reference: null, reversal_of_entry_id: null, store: { id: 70, name: 'Centro' } },
  };
  const VENTAS = { code: 'VEN', name: 'Ventas' };
  const ADMIN = { code: 'ADM', name: 'Administrativo' };
  const ACME = { third_party_tax_id: '900123456', third_party_name: 'ACME S.A.S.', third_party_type: 'customer' };
  const BETA = { third_party_tax_id: '800555111', third_party_name: 'Beta Ltda', third_party_type: 'supplier' };
  const line = (id: number, entry_id: number, account_id: number, debit: number, credit: number, tp: any = {}) => ({
    id, entry_id, account_id, debit_amount: debit, credit_amount: credit, description: null,
    third_party_type: null, third_party_tax_id: null, third_party_name: null, third_party_dv: null,
    third_party_document_type: null, store_id: null, store: null, cost_center: null, ...tp,
  });
  const LINES = [
    line(1, 10, 2, 1000, 0, ACME), // saldo inicial ACME en 130505
    line(2, 10, 4, 0, 1000, ACME),
    line(3, 11, 2, 500, 0, ACME),
    line(4, 11, 4, 0, 500, ACME),
    line(5, 12, 2, 0, 300, ACME),
    line(6, 12, 1, 300, 0), // caja imputada a 1305 sin tercero (cuenta padre)
    line(7, 13, 3, 0, 700, BETA),
    line(8, 13, 2, 700, 0, BETA),
    line(9, 14, 2, 999, 0, ACME), // borrador: nunca se lee
    line(10, 15, 2, 50, 0, ACME), // después de date_to
    // FV6 fix1: Ana (Ventas) devengó 2.500; Marta (Administrativo) 3.000.
    line(11, 16, 5, 2500, 0, { cost_center: VENTAS }),
    line(12, 16, 7, 0, 2500, { cost_center: VENTAS }),
    line(13, 16, 6, 3000, 0, { cost_center: ADMIN }),
    line(14, 16, 7, 0, 3000, { cost_center: ADMIN }),
  ];

  const dateOk = (date: Date, f: any) =>
    !f || ((f.lt == null || date < f.lt) && (f.gte == null || date >= f.gte) && (f.lte == null || date <= f.lte));
  const fieldOk = (value: any, cond: any): boolean => {
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond) return cond.in.includes(value);
      if ('startsWith' in cond) return typeof value === 'string' && value.startsWith(cond.startsWith);
      if ('equals' in cond) return String(value ?? '').toLowerCase() === String(cond.equals).toLowerCase();
      if ('contains' in cond) return String(value ?? '').toLowerCase().includes(String(cond.contains).toLowerCase());
      return dateOk(value, cond);
    }
    return value === cond;
  };
  const matches = (row: any, where: any): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([key, cond]: [string, any]) => {
      if (key === 'AND') return cond.every((c: any) => matches(row, c));
      if (key === 'OR') return cond.some((c: any) => matches(row, c));
      if (key === 'entry') return matches(ENTRIES[row.entry_id], cond);
      if (key === 'cost_center') return row.cost_center != null && matches(row.cost_center, cond);
      return fieldOk(row[key], cond);
    });
  };

  const build = () => {
    const prisma: any = {
      chart_of_accounts: {
        findMany: jest.fn(async ({ where }: any) => ACCOUNTS.filter((a) => matches(a, where))),
      },
      accounting_entry_lines: {
        groupBy: jest.fn(async ({ by, where }: any) => {
          const groups = new Map<string, any>();
          for (const l of LINES.filter((r) => matches(r, where))) {
            const key = by.map((k: string) => (l as any)[k]).join('|');
            const g = groups.get(key) ?? {
              ...Object.fromEntries(by.map((k: string) => [k, (l as any)[k]])),
              _sum: { debit_amount: 0, credit_amount: 0 },
            };
            g._sum.debit_amount += l.debit_amount;
            g._sum.credit_amount += l.credit_amount;
            groups.set(key, g);
          }
          return [...groups.values()];
        }),
        findMany: jest.fn(async ({ where }: any) =>
          LINES.filter((l) => matches(l, where))
            .sort((a, b) => ENTRIES[a.entry_id].entry_date - ENTRIES[b.entry_id].entry_date || a.id - b.id)
            .map((l) => ({
              ...l,
              account: ACCOUNTS.find((a) => a.id === l.account_id),
              entry: ENTRIES[l.entry_id],
            })),
        ),
      },
      cost_centers: {
        findFirst: jest.fn(async ({ where }: any) =>
          [VENTAS, ADMIN].find((c) => c.code === where.code) ?? null,
        ),
      },
      // Resolver de documentos (FT1): FE-1045 de ACME.
      $queryRaw: jest.fn(async (q: any) => {
        if (!q.sql.includes('FROM invoices i')) return [];
        const ids = (q.values.find((v: unknown) => Array.isArray(v)) as number[]) ?? [];
        return [
          { id: 501, reference: 'FE-1000', variant: 'sales_invoice', third_party_name: 'ACME S.A.S.', third_party_tax_id: '900123456', document_date: null, organization_id: 1, store_id: 70, link_id: 501 },
          { id: 502, reference: 'FE-1045', variant: 'sales_invoice', third_party_name: 'ACME S.A.S.', third_party_tax_id: '900123456', document_date: null, organization_id: 1, store_id: 70, link_id: 502 },
        ].filter((r) => ids.includes(r.id));
      }),
    };
    const service = new AccountingReportsService(
      prisma,
      { getFiscalScope: jest.fn().mockResolvedValue('STORE') } as any,
    );
    return { service, prisma };
  };
  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      { organization_id: 1, store_id: 70, app_type: 'STORE_ADMIN', user_id: 9 } as any,
      fn,
    );

  /** final = inicial + débitos − créditos (débito) o + créditos − débitos (crédito). */
  const expectByNature = (section: any) => {
    const movement =
      section.nature === 'credit'
        ? section.total_credit - section.total_debit
        : section.total_debit - section.total_credit;
    expect(section.closing_balance).toBeCloseTo(section.opening_balance + movement, 2);
    const last = section.lines[section.lines.length - 1];
    if (last) expect(last.running_balance).toBeCloseTo(section.closing_balance, 2);
  };

  it('por cuenta con subcuentas: saldo inicial, movimientos y saldo final por naturaleza', async () => {
    const { service } = build();
    const result: any = await run(() =>
      service.getAuxiliaryLedger({ account_code: '1305', date_from: '2026-01-01', date_to: '2026-06-30' }),
    );
    expect(result.account).toEqual({ code: '1305', name: 'Clientes' });
    expect(result.accounts.map((a: any) => a.account_code)).toEqual(['1305', '130505']);
    const sub = result.accounts.find((a: any) => a.account_code === '130505');
    // Inicial: FE-1000 (1.000). Rango: +500 (FE-1045) −300 (pago) +700 (Beta). El borrador y agosto no entran.
    expect(sub).toMatchObject({ opening_balance: 1000, total_debit: 1200, total_credit: 300, closing_balance: 1900 });
    expect(sub.lines.map((l: any) => l.entry_number)).toEqual(['AS-0011', 'AS-0012', 'AS-0013']);
    for (const section of result.accounts) expectByNature(section);
    expect(result.totals).toMatchObject({ opening_balance: 1000, total_debit: 1500, total_credit: 300, closing_balance: 2200 });
  });

  it('cada movimiento trae su documento origen enlazado y su tercero, sin ids en el texto', async () => {
    const { service } = build();
    const result: any = await run(() =>
      service.getAuxiliaryLedger({ account_code: '130505', date_from: '2026-01-01', date_to: '2026-06-30' }),
    );
    const [sale, payment] = result.accounts[0].lines;
    expect(sale.source).toMatchObject({ display: 'Factura FE-1045', document_type: 'invoice', status: 'linked' });
    expect(sale.third_party_display).toBe('ACME S.A.S. · NIT 900123456');
    expect(sale.store_name).toBe('Centro');
    expect(payment.source.display).toBe('Manual');
  });

  it('FV2 · TV2 (aditivo): cada movimiento trae tipo y estado legibles y el documento y DV del tercero', async () => {
    const { service } = build();
    const result: any = await run(() =>
      service.getAuxiliaryLedger({ account_code: '130505', date_from: '2026-01-01', date_to: '2026-06-30' }),
    );
    const [sale, payment] = result.accounts[0].lines;
    expect(sale).toMatchObject({
      entry_type_label: 'Venta',
      status_label: 'Contabilizado',
      source_reference: 'FE-1045',
      third_party_document_type: null,
      third_party_dv: null,
    });
    expect(payment).toMatchObject({ entry_type_label: 'Manual', source_reference: null });
  });

  it('por tercero (NIT): todas sus cuentas; cuenta crédito con inicial + créditos − débitos', async () => {
    const { service } = build();
    const result: any = await run(() =>
      service.getAuxiliaryLedger({ third_party: '900.123.456-7', date_from: '2026-01-01', date_to: '2026-06-30' }),
    );
    expect(result.third_party).toMatchObject({ name: 'ACME S.A.S.', tax_id: '900123456' });
    expect(result.accounts.map((a: any) => a.account_code)).toEqual(['130505', '4135']);
    const revenue = result.accounts.find((a: any) => a.account_code === '4135');
    expect(revenue).toMatchObject({ nature: 'credit', opening_balance: 1000, total_credit: 500, total_debit: 0, closing_balance: 1500 });
    for (const section of result.accounts) expectByNature(section);
  });

  it('cuenta y tercero combinados: solo las líneas de ese tercero en esa cuenta', async () => {
    const { service } = build();
    const result: any = await run(() =>
      service.getAuxiliaryLedger({ account_code: '1305', third_party: 'Beta Ltda', date_from: '2026-01-01', date_to: '2026-06-30' }),
    );
    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0]).toMatchObject({ account_code: '130505', opening_balance: 0, total_debit: 700, closing_balance: 700 });
    expect(result.accounts[0].lines.map((l: any) => l.entry_number)).toEqual(['AS-0013']);
  });

  it('FV6 fix1: por centro de costo solo salen sus líneas, con su columna, y suma lo mismo que el reporte', async () => {
    const { service } = build();
    const result: any = await run(() =>
      service.getAuxiliaryLedger({ cost_center: 'ven', date_from: '2026-01-01', date_to: '2026-06-30' }),
    );
    expect(result.cost_center).toEqual({ code: 'VEN', name: 'Ventas' });
    expect(result.accounts.map((a: any) => a.account_code)).toEqual(['2505', '5205']);
    const lines = result.accounts.flatMap((a: any) => a.lines);
    expect(lines.map((l: any) => l.cost_center_name)).toEqual(['Ventas', 'Ventas']);
    expect(JSON.stringify(result)).not.toMatch(/"cost_center_id"/);

    // Reporte de nómina por centro de costo con el mismo ítem (Ana en Ventas).
    const { buildCostCenterRows } = require('../../../../common/reports/payroll-report.shared');
    const report = buildCostCenterRows(
      [
        { employee_id: 501, cost_center: 'sales', center: { ...VENTAS, kind: 'sales' }, total_earnings: 2500, total_deductions: 0, total_employer_costs: 0, net_pay: 2500 },
        { employee_id: 503, cost_center: 'administrative', center: { ...ADMIN, kind: 'administrative' }, total_earnings: 3000, total_deductions: 0, total_employer_costs: 0, net_pay: 3000 },
      ],
      [{ ...ADMIN, kind: 'administrative' }, { ...VENTAS, kind: 'sales' }],
    );
    const ventas = report.find((r: any) => r.code === 'VEN');
    const expense = result.accounts.find((a: any) => a.account_code === '5205');
    const payable = result.accounts.find((a: any) => a.account_code === '2505');
    expect(expense.total_debit).toBe(ventas.earnings);
    expect(payable.total_credit).toBe(ventas.net_pay);
  });

  it('FV6 fix1: centro de costo + cuenta se cruzan en la misma línea', async () => {
    const { service } = build();
    const both: any = await run(() =>
      service.getAuxiliaryLedger({ account_code: '5105', cost_center: 'VEN' }),
    );
    expect(both.accounts).toEqual([]);
    const admin: any = await run(() =>
      service.getAuxiliaryLedger({ account_code: '25', cost_center: 'ADM' }),
    );
    expect(admin.accounts).toHaveLength(1);
    expect(admin.accounts[0]).toMatchObject({ account_code: '2505', total_credit: 3000 });
  });

  it('sin rango: no hay saldo inicial y entran todos los movimientos contabilizados', async () => {
    const { service } = build();
    const result: any = await run(() => service.getAuxiliaryLedger({ account_code: '2205' }));
    expect(result.accounts[0]).toMatchObject({ opening_balance: 0, total_credit: 700, closing_balance: 700 });
    expectByNature(result.accounts[0]);
  });

  it('sin cuenta ni tercero → 400 en español; cuenta inexistente → 404', async () => {
    const { service } = build();
    await expect(run(() => service.getAuxiliaryLedger({}))).rejects.toThrow(VendixHttpException);
    await expect(run(() => service.getAuxiliaryLedger({}))).rejects.toMatchObject({
      response: expect.objectContaining({
        message: expect.stringContaining('Elige una cuenta, un tercero o un centro de costo'),
      }),
    });
    await expect(run(() => service.getAuxiliaryLedger({ account_code: '9999' }))).rejects.toThrow(VendixHttpException);
  });
});
