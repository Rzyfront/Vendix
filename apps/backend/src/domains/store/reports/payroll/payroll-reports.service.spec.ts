import { RequestContextService } from '../../../../common/context/request-context.service';
import { PayrollReportsService } from './payroll-reports.service';

/**
 * RQ3.1 — provisions add up every valid run of the range (by period_end) and,
 * with fiscal_scope STORE, only the employees/runs of the store in context.
 * The fake prisma applies the filters the service sends, so a wrong filter
 * shows up as wrong rows, not as a mock mismatch.
 */
describe('PayrollReportsService (RQ3.1)', () => {
  const STORE_A = 10;
  const STORE_B = 20;

  const employees = [
    { id: 1, first_name: 'Ana', last_name: 'Alvarez', hire_date: new Date('2024-01-01'), base_salary: 2000000, status: 'active', stores: [STORE_A] },
    { id: 2, first_name: 'Beto', last_name: 'Bernal', hire_date: new Date('2024-02-01'), base_salary: 3000000, status: 'active', stores: [STORE_B] },
    { id: 3, first_name: 'Cata', last_name: 'Castro', hire_date: new Date('2024-03-01'), base_salary: 1500000, status: 'active', stores: [STORE_A, STORE_B] },
  ];

  // One run per month, Jan..Jun 2026, store A; plus one run of store B.
  const month = (m: number) => ({
    start: new Date(Date.UTC(2026, m - 1, 1)),
    end: new Date(Date.UTC(2026, m, 0)),
  });
  const runs = [1, 2, 3, 4, 5, 6].map((m) => ({
    id: 100 + m,
    organization_id: 1,
    store_id: STORE_A,
    status: 'paid',
    period_start: month(m).start,
    period_end: month(m).end,
  }));
  runs.push({
    id: 200, organization_id: 1, store_id: STORE_B, status: 'paid',
    period_start: month(1).start, period_end: month(1).end,
  });
  runs.push({
    id: 300, organization_id: 1, store_id: STORE_A, status: 'cancelled',
    period_start: month(3).start, period_end: month(3).end,
  });

  const items = [
    ...runs.slice(0, 6).map((r) => ({
      employee_id: 1,
      run_id: r.id,
      provisions: { severance: 100, severance_interest: 12, bonus: 100, vacation: 50 },
    })),
    { employee_id: 2, run_id: 200, provisions: { severance: 999, severance_interest: 1, bonus: 1, vacation: 1 } },
    { employee_id: 1, run_id: 300, provisions: { severance: 5000, severance_interest: 0, bonus: 0, vacation: 0 } },
  ];

  const inRange = (run: (typeof runs)[number], where: any) => {
    if (where.organization_id !== run.organization_id) return false;
    if (where.store_id !== undefined && where.store_id !== run.store_id) return false;
    if (!where.status.in.includes(run.status)) return false;
    const range = where.period_end;
    if (range?.gte && run.period_end < range.gte) return false;
    if (range?.lte && run.period_end > range.lte) return false;
    return true;
  };

  const build = (fiscalScope: 'STORE' | 'ORGANIZATION', undone: number[] = []) => {
    const prisma: any = {
      payroll_items: {
        findMany: jest.fn(async ({ where }: any) =>
          items
            .filter((i) => {
              const run = runs.find((r) => r.id === i.run_id)!;
              return inRange(run, where.payroll_run);
            })
            .map((i) => ({ employee_id: i.employee_id, provisions: i.provisions })),
        ),
      },
      employees: {
        findMany: jest.fn(async ({ where }: any) =>
          employees
            .filter((e) => {
              // Quién no está en ninguna tienda: `importUndoneEmployeeIds`.
              if (!where.OR) return e.stores.length === 0;
              const storeId = where.employee_stores?.some?.store_id;
              if (storeId !== undefined && !e.stores.includes(storeId)) return false;
              return where.OR.some(
                (c: any) => (c.status === e.status && !c.id?.notIn?.includes(e.id)) || c.id?.in?.includes(e.id),
              );
            })
            .map(({ stores, status, ...rest }) => rest),
        ),
      },
      payroll_runs: { findMany: jest.fn() },
      import_run_items: { findMany: jest.fn(async () => undone.map((entity_id) => ({ entity_id }))) },
      withoutScope: () => prisma,
    };
    const fiscal: any = { getFiscalScope: jest.fn().mockResolvedValue(fiscalScope) };
    return new PayrollReportsService(prisma, fiscal);
  };

  const as = <T>(store_id: number, fn: () => Promise<T>) =>
    RequestContextService.run(
      { user_id: 9, organization_id: 1, store_id, is_owner: true, is_super_admin: false },
      fn,
    );

  it('sums the 6 runs of a 6-month range (by period_end) and ignores cancelled runs', async () => {
    const service = build('STORE');
    const rows = await as(STORE_A, () =>
      service.getPayrollProvisions('2026-01-01', '2026-06-30'),
    );
    const ana = rows.find((r) => r.employee_name === 'Ana Alvarez')!;
    expect(ana.severance).toBe(600);
    expect(ana.severance_interest).toBe(72);
    expect(ana.bonus).toBe(600);
    expect(ana.vacation).toBe(300);
    expect(ana.total_provisions).toBe(600 + 72 + 600 + 300);
  });

  it('a 1-month range only adds that month', async () => {
    const service = build('STORE');
    const rows = await as(STORE_A, () =>
      service.getPayrollProvisions('2026-03-01', '2026-03-31'),
    );
    expect(rows.find((r) => r.employee_name === 'Ana Alvarez')!.severance).toBe(100);
  });

  it('with fiscal_scope STORE lists only the employees of the store in context, no foreign $0 rows', async () => {
    const service = build('STORE');
    const rows = await as(STORE_A, () =>
      service.getPayrollProvisions('2026-01-01', '2026-06-30'),
    );
    expect(rows.map((r) => r.employee_name)).toEqual(['Ana Alvarez', 'Cata Castro']);
    // Store B's run never leaks into store A's figures.
    expect(rows.some((r) => r.severance === 999)).toBe(false);

    const rowsB = await as(STORE_B, () =>
      service.getPayrollProvisions('2026-01-01', '2026-06-30'),
    );
    expect(rowsB.map((r) => r.employee_name)).toEqual(['Beto Bernal', 'Cata Castro']);
    expect(rowsB.find((r) => r.employee_name === 'Beto Bernal')!.severance).toBe(999);
    expect(rowsB.find((r) => r.employee_name === 'Cata Castro')!.severance).toBe(0);
  });

  it('with fiscal_scope ORGANIZATION keeps one organization-wide payroll (all employees and runs)', async () => {
    const service = build('ORGANIZATION');
    const rows = await as(STORE_A, () =>
      service.getPayrollProvisions('2026-01-01', '2026-06-30'),
    );
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.employee_name === 'Beto Bernal')!.severance).toBe(999);
  });

  it('QUI-1471 · quien salió de su tienda al deshacer una importación no sale en $0; con nómina en el rango, sí', async () => {
    const gone = { ...employees[2], id: 4, last_name: 'Zapata', stores: [] as number[] };
    employees.push(gone, { ...gone, id: 5, last_name: 'Zuluaga' });
    try {
      const rows = await as(STORE_A, () => build('ORGANIZATION', [1, 4]).getPayrollProvisions('2026-01-01', '2026-06-30'));
      const names = rows.map((r) => r.employee_name);
      expect(names).not.toContain('Cata Zapata');
      expect(names).toEqual(expect.arrayContaining(['Ana Alvarez', 'Cata Zuluaga']));
    } finally {
      employees.splice(3);
    }
  });

  it('P3-5: STORE scope without a store in context fails closed with a 400 in Spanish, not a generic 500', async () => {
    const service = build('STORE');
    const run = RequestContextService.run(
      { user_id: 9, organization_id: 1, is_owner: true, is_super_admin: false } as any,
      () => service.getPayrollProvisions('2026-01-01', '2026-06-30'),
    );
    await expect(run).rejects.toMatchObject({
      errorCode: 'STORE_CONTEXT_001',
      message: expect.stringContaining('Abre los reportes de nómina desde una tienda'),
    });
  });
});
